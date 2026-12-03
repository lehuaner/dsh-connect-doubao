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
  '请依次完成 3 步，每步用一个工具调用，最后给出总结：',
  '1) 列出 D:\\Code\\Project\\未知\\dsh-plugins 目录顶层文件',
  '2) 读取 D:\\Code\\Project\\未知\\dsh-plugins\\doubao-fix\\package.json 的 version 字段',
  '3) 搜索 src 目录下包含 "a_bogus" 的文件',
  '每步必须用工具，最后用一句话总结三步的结果。',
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
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'person-deepseek-v4-1-flash-261017', stream: false, messages, tools: TOOLS }),
        signal: controller.signal,
      })
      const json = await res.json()
      const choice = json.choices?.[0]
      if (!choice) throw new Error(`no choices: ${JSON.stringify(json).slice(0, 200)}`)
      const msg = choice.message ?? {}
      const content = msg.content ?? ''
      const calls = msg.tool_calls ?? []
      if (content.trim()) texts.push(content.trim())
      finishReason = choice.finish_reason ?? ''
      if (calls.length === 0) {
        finalText = content.trim()
        break
      }
      rounds.push(calls.map((c) => c.function?.name).join(','))
      // 执行工具（真实执行）
      const toolMessages = []
      for (const call of calls) {
        const args = JSON.parse(call.function?.arguments ?? '{}')
        let output = ''
        try {
          const { execFileSync } = await import('node:child_process')
          output = execFileSync('pwsh', ['-NoProfile', '-Command', args.command], {
            encoding: 'utf8', timeout: 30_000, cwd: 'D:\\Code\\Project\\未知\\dsh-plugins',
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
  const pass2 = finalText.length > 0 && finishReason === 'stop'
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
