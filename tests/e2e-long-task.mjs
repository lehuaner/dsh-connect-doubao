/**
 * 长任务端到端测试：8 个不同步骤，完整记录每一轮的请求/工具/输出/耗时。
 *
 * 输出：doubao-long-task-<timestamp>.log（项目根目录）
 *
 * 跑法：node tests/e2e-long-task.mjs
 */
import { createDoubaoShim } from '../lib/index.js'
import { writeFileSync, appendFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const LOG = `D:/Code/Project/未知/dsh-plugins/dsh-connect-doubao/doubao-long-task-${STAMP}.log`
const CWD = 'D:\\Code\\Project\\未知\\dsh-plugins\\dsh-connect-doubao'

const MARKER = 'LONG-' + Date.now().toString(36).toUpperCase()
writeFileSync(`${CWD}\\long-marker.txt`, MARKER, 'utf8')

const PROMPT = [
  '这是一个 8 步的验证任务，每一步都必须真实调用 pwsh 工具执行，禁止凭记忆或猜测回答。',
  `工作目录：${CWD}`,
  '请依次执行以下 8 步，每步一条命令：',
  '1) 用 Get-Content long-marker.txt 读出文件内容（标记）',
  '2) 用 Get-Content package.json | Select-String version 读出版本号',
  '3) 用 (Get-ChildItem src -Filter *.ts).Count 统计 ts 文件数',
  '4) 用 (Get-ChildItem tests -Filter *.test.ts).Count 统计测试文件数',
  '5) 用 Select-String -Path src/doubao-upstream.ts -Pattern signUrl 统计签名调用处数',
  '6) 用 git log --oneline -3 查看最近 3 条提交',
  '7) 用 Get-Date -Format yyyy-MM-dd 获取今天日期',
  '8) 用 Write-Output "STEP8-OK" 输出一个固定标记',
  '每执行完一步继续下一步，8 步全部完成后，用一段话总结所有结果。',
  '重要：标记和统计数字都是动态的，你不执行工具绝对不可能知道，编造会判失败。',
].join('\n')

const TOOLS = [{
  type: 'function',
  function: {
    name: 'pwsh',
    description: 'Run a PowerShell command in the workspace',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string' }, description: { type: 'string' } },
      required: ['command', 'description'],
    },
  },
}]

function log(s = '') {
  const line = `[${new Date().toISOString().slice(11, 23)}] ${s}`
  console.log(line)
  appendFileSync(LOG, line + '\n')
}

async function main() {
  log('=== 长任务开始 ===')
  log(`日志文件: ${LOG}`)
  log(`工作目录: ${CWD}`)
  log(`随机标记: ${MARKER}`)
  log('')

  const shim = createDoubaoShim({})
  const base = await shim.baseUrl()
  const token = shim.token()
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 300_000)

  let messages = [{ role: 'user', content: PROMPT }]
  let finalText = ''
  let finishReason = ''
  let round = 0
  const allTexts = []
  const executedCommands = []

  try {
    while (round < 14) {
      round++
      log(`--- 第 ${round} 轮请求 ---`)
      log(`历史消息数: ${messages.length}`)
      // dump 每轮最后一个 tool 消息的内容，确认工具结果是否正确进入下一轮
      for (const m of [...messages].slice(-3)) {
        const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
        log(`  [history] ${m.role}${m.tool_call_id ? ' id=' + m.tool_call_id : ''}: ${c.slice(0, 180).replace(/\n/g, ' | ')}`)
      }

      const t0 = Date.now()
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        // 唯一 session_id：强制 shim 用新的 continuityKey，避免命中
        // ~/.dsh/dsh-connect-doubao-conversations.json 里旧任务的 conversationId
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'session_id': `e2e-long-${STAMP}`,
        },
        body: JSON.stringify({ model: 'person-deepseek-v4-1-flash-261017', stream: true, messages, tools: TOOLS }),
        signal: controller.signal,
      })
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`)
      log(`上游响应: HTTP ${res.status}, content-type=${res.headers.get('content-type')}`)

      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let buf = '', content = '', reasoning = ''
      const callsById = new Map()
      let sseFrames = 0, chunkCount = 0
      finishReason = ''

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
          if (payload === '[DONE]') { sseFrames++; continue }
          let obj
          try { obj = JSON.parse(payload) } catch { continue }
          sseFrames++
          const ch = obj.choices?.[0]
          if (!ch) continue
          const d = ch.delta ?? {}
          if (d.content) { content += d.content; chunkCount++ }
          if (d.reasoning_content) reasoning += d.reasoning_content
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
      log(`SSE: ${sseFrames} 帧, ${chunkCount} 个文本块, 耗时 ${Date.now() - t0}ms`)
      log(`文本长度: ${content.length}, 推理长度: ${reasoning.length}, 工具数: ${calls.length}, finish=${finishReason || '(无)'}`)
      if (content.trim()) {
        log(`模型文本: ${content.trim().slice(0, 300).replace(/\n/g, ' | ')}`)
        allTexts.push(content.trim())
      }
      if (reasoning) log(`推理片段: ${reasoning.slice(0, 150).replace(/\n/g, ' ')}`)

      if (calls.length === 0) {
        finalText = content.trim()
        log(`无工具调用，任务结束。最终答案长度=${finalText.length}`)
        log('=== 结束时的完整 messages（发给上游的最后状态）===')
        for (let i = 0; i < messages.length; i++) {
          const m = messages[i]
          const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
          log(`  [${i}] ${m.role}${m.tool_call_id ? ' id=' + m.tool_call_id : ''}: ${c.slice(0, 220).replace(/\n/g, ' | ')}`)
        }
        log('=== messages 结束 ===')
        break
      }

      for (const call of calls) {
        log(`工具调用: ${call.function.name}`)
        log(`  参数: ${call.function.arguments.slice(0, 400)}`)
        let args
        try { args = JSON.parse(call.function.arguments || '{}') } catch { args = {} }
        const cmd = args.command ?? ''
        executedCommands.push(cmd)
        log(`  命令: ${cmd.slice(0, 200)}`)
        let output = ''
        const t1 = Date.now()
        try {
          output = execFileSync('pwsh', ['-NoProfile', '-Command', cmd], {
            encoding: 'utf8', timeout: 30_000, cwd: CWD, stdio: ['ignore', 'pipe', 'pipe'],
          }).slice(0, 3000)
          log(`  执行成功: ${Date.now() - t1}ms, 输出 ${output.length} 字符`)
        } catch (e) {
          output = `ERR: ${String(e.message).slice(0, 300)}\n${e.stdout ?? ''}`.slice(0, 3000)
          log(`  执行失败: ${Date.now() - t1}ms, ${String(e.message).slice(0, 200)}`)
        }
        log(`  输出片段: ${output.slice(0, 250).replace(/\n/g, ' | ')}`)
        commands.push({ role: 'tool', tool_call_id: call.id, content: output })
      }
      messages = [...messages, { role: 'assistant', content: content || '', tool_calls: calls }, ...commands]
      commands.length = 0
      log(`本轮完成，累计执行 ${executedCommands.length} 条不同命令`)
      log('')
    }
  } catch (e) {
    log(`ERROR: ${String(e.message).slice(0, 400)}`)
  } finally {
    clearTimeout(timeout)
    await shim.close().catch(() => {})
  }

  const uniqueCommands = new Set(executedCommands).size
  const dupTexts = allTexts.filter((t, i) => allTexts.indexOf(t) !== i)
  log('')
  log('=== 任务汇总 ===')
  log(`总轮数: ${round}`)
  log(`执行命令数: ${executedCommands.length}, 不同命令数: ${uniqueCommands}`)
  log(`最终答案长度: ${finalText.length}`)
  log(`重复文本块: ${dupTexts.length}`)
  log(`标记 ${MARKER} 出现在答案中: ${finalText.includes(MARKER)}`)
  log(`版本 0.9.0 出现在答案中: ${finalText.includes('0.9.0')}`)
  const pass = uniqueCommands >= 6 && finalText.includes(MARKER) && finalText.includes('0.9.0') && dupTexts.length === 0
  log(`验收: ${pass ? 'PASS' : 'FAIL'}`)
  log('=== 日志结束 ===')
  process.exit(pass ? 0 : 1)
}

const commands = []
main()
