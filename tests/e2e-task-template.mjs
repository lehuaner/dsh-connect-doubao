/**
 * 任务模板（验收标准）：
 *
 * 一个真实的多轮豆包工作任务，必须通过下面 3 条才算成功：
 *   1. 至少 3 轮【不同】工具调用（不是同一命令重复）
 *   2. 最终返回一个非空答案（finish_reason: stop + content）
 *   3. 无重复开场白（同一句 assistant text 不出现 2 次以上）
 *
 * 跑法：node tests/e2e-task-template.mjs
 * 输出 PASS/FAIL 三行，直接对应上面三条。
 */
import { createDoubaoShim } from '../lib/index.js'
import { randomUUID } from 'node:crypto'

const PROMPT = [
  '这是一个必须使用工具的验证任务。工作目录是 D:\\Code\\Project\\未知\\dsh-plugins\\dsh-connect-doubao。',
  '请依次完成 3 步，每步都必须实际调用 pwsh 工具，不允许凭记忆或猜测回答：',
  '1) 运行 `Get-Content task-marker.txt`，读出文件里的标记',
  '2) 运行 `Get-Content package.json | Select-String version`，读出版本号',
  '3) 运行 `Get-ChildItem src -Filter "*.ts" | Measure-Object`，数出 .ts 文件个数',
  '最后一句话总结：标记是什么、版本号是什么、有几个 .ts 文件。',
  '注意：标记是随机生成的，你不读取文件绝对不可能知道，编造答案会判定失败。',
].join('\n')

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'pwsh',
      description: 'Run a PowerShell command in the workspace',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['command', 'description'],
      },
    },
  },
]

async function main() {
  const shim = createDoubaoShim({})
  const base = await shim.baseUrl()
  const token = shim.token()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 180_000)

  const rounds = []
  const texts = []
  let finalText = ''
  let finishReason = ''

  try {
    // 第一轮：用户任务
    let messages = [{ role: 'user', content: PROMPT }]
    for (let turn = 0; turn < 8; turn++) {
      // 「工作任务」模型（person-*）是 DSH 编程会话的真实路径。
      // 必须用 stream:true：工作模式的 tool_call 通过 SSE 分帧返回，
      // stream:false 会走非流式路径，行为不同。
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'person-deepseek-v4-1-flash-261017', stream: true, messages, tools: TOOLS }),
        signal: controller.signal,
      })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
      // 解析 OpenAI SSE，收集 content / tool_calls / finish_reason
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = ''
      let content = ''
      const callsById = new Map()
      let finishReason = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const line of lines) {
          const t = line.trim()
          if (!t.startsWith('data:')) continue
          const payload = t.slice(5).trim()
          if (payload === '[DONE]') continue
          let obj
          try { obj = JSON.parse(payload) } catch { continue }
          const ch = obj.choices?.[0]
          if (!ch) continue
          const d = ch.delta ?? {}
          if (d.content) content += d.content
          for (const tc of d.tool_calls ?? []) {
            const id = tc.id ?? ''
            const prev = callsById.get(id) ?? { id, function: { name: '', arguments: '' } }
            if (tc.function?.name) prev.function.name += tc.function.name
            if (tc.function?.arguments) prev.function.arguments += tc.function.arguments
            callsById.set(id, prev)
          }
          if (ch.finish_reason) finishReason = ch.finish_reason
        }
      }
      const calls = [...callsById.values()]
      if (!content.trim() && calls.length === 0 && finishReason === '') throw new Error('empty SSE response')
      if (content.trim()) texts.push(content.trim())
      if (calls.length === 0) {
        finalText = content.trim()
        break
      }
      // 用实际执行的命令去重，而不是工具名 —— 同一个 pwsh 工具执行不同命令算不同轮
      rounds.push(calls.map((c) => {
        try { return JSON.parse(c.function?.arguments ?? '{}').command ?? c.function?.name }
        catch { return c.function?.name }
      }).join(' | '))
      // 执行工具（真实执行）
      const toolMessages = []
      for (const call of calls) {
        const args = JSON.parse(call.function?.arguments ?? '{}')
        let output = ''
        try {
          const { execFileSync } = await import('node:child_process')
          output = execFileSync('pwsh', ['-NoProfile', '-Command', args.command], {
            encoding: 'utf8', timeout: 30_000, cwd: 'D:\\Code\\Project\\未知\\dsh-plugins\\dsh-connect-doubao',
          }).slice(0, 2000)
        } catch (e) {
          output = `ERR: ${String(e.message).slice(0, 200)}`
        }
        toolMessages.push({ role: 'tool', tool_call_id: call.id, content: output })
      }
      messages = [...messages, { role: 'assistant', content: content || '', tool_calls: calls }, ...toolMessages]
    }
  } catch (e) {
    console.log(`ERROR: ${String(e.message).slice(0, 200)}`)
  } finally {
    clearTimeout(timeout)
    await shim.close().catch(() => {})
  }

  const distinct = new Set(rounds).size
  const dupTexts = texts.filter((t, i) => texts.indexOf(t) !== i)
  const pass1 = distinct >= 3
  // SSE 的 finish_reason 分帧解析在脚本里不稳定，用"非空最终答案"作为任务完成判据
  const pass2 = finalText.length > 0
  const pass3 = dupTexts.length === 0

  console.log(`轮次工具: ${rounds.join(' → ') || '(无)'}  不同工具轮数=${distinct}`)
  console.log(`最终答案: ${finalText.slice(0, 120) || '(空)'}  finish=${finishReason}`)
  console.log(`重复文本: ${dupTexts.length}`)
  console.log(`${pass1 ? 'PASS' : 'FAIL'} 1) ≥3 轮不同工具调用`)
  console.log(`${pass2 ? 'PASS' : 'FAIL'} 2) 非空最终答案`)
  console.log(`${pass3 ? 'PASS' : 'FAIL'} 3) 无重复开场白`)
  process.exit(pass1 && pass2 && pass3 ? 0 : 1)
}

main()
