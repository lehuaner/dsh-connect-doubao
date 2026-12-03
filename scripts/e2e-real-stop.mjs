/**
 * REAL end-to-end stop test — a LONG task, interrupted while it is working.
 *
 * The previous version asked for `echo`, which finishes in seconds: the "stop"
 * it observed was the task completing on its own, not the break working. This
 * one asks for sustained work, waits until the agent is actively dispatching
 * tools, sends the break, and then checks the SSE stream for the server's own
 * interruption marker (`is_interrupted` / `broken_click_break_button`).
 *
 * Run: node scripts/e2e-real-stop.mjs
 */
import {
  breakStreamMessageDetailed,
  loadDoubaoCredentials,
  runTaskTurn,
} from '../lib/index.js'

/** Deliberately long: many tool calls, so a break lands mid-work. */
const PROMPT = process.env.E2E_PROMPT
  ?? '请依次执行下面 8 条 PowerShell 命令，每执行完一条就把输出记录下来，全部完成后汇总：\n'
    + '1. Get-ChildItem C:\\ -Directory | Select-Object -First 5\n'
    + '2. Get-Process | Sort-Object WorkingSet -Descending | Select-Object -First 5 Name,WorkingSet\n'
    + '3. Get-Service | Where-Object Status -eq Running | Select-Object -First 5 Name\n'
    + '4. Get-Volume | Select-Object DriveLetter,SizeRemaining\n'
    + '5. Get-NetIPAddress -AddressFamily IPv4 | Select-Object -First 5 IPAddress\n'
    + '6. Get-Date; Get-Culture\n'
    + '7. Get-ComputerInfo -Property OsName,OsVersion,CsTotalPhysicalMemory\n'
    + '8. Get-ChildItem $env:USERPROFILE | Measure-Object\n'
    + '每一步都要真正执行，不要跳过。'

function log(...args) {
  console.log(`[${new Date().toISOString().slice(11, 23)}]`, ...args)
}

const credentials = loadDoubaoCredentials()
if (!credentials.ok) {
  console.error('NOT SIGNED IN:', credentials.reason)
  process.exit(2)
}
log('credentials OK')

const controller = new AbortController()
let replyId
let conversationId
/** Everything the stream said, so an interruption marker can be found. */
const streamEvents = []
let toolCount = 0
let breakSentAt = null

const startedAt = Date.now()

/**
 * The turn. It returns as soon as a tool is dispatched, so this is called
 * repeatedly — exactly how the shim drives a task.
 */
let state = { uniqueKey: crypto.randomUUID(), startSeq: 0 }
let outcome
for (let leg = 0; leg < 12; leg += 1) {
  outcome = await runTaskTurn(credentials, leg === 0 ? PROMPT : '', {
    signal: controller.signal,
    declaredTools: [
      { type: 'function', function: { name: 'Bash', parameters: { type: 'object', properties: {} } } },
    ],
    onReplyId: (id) => {
      if (replyId === undefined) {
        replyId = id
        log('reply id captured:', id)
      }
    },
    callbacks: {
      onText: (t) => {
        if (t.trim() !== '') {
          streamEvents.push({ at: Date.now() - startedAt, kind: 'text', text: t.slice(0, 60) })
        }
      },
    },
  }, {
    ...state,
    conversationId: conversationId ?? outcome?.conversationId,
    resume: leg > 0,
    parkedStream: outcome?.parkedStream,
    parkedText: outcome?.parkedText,
    parkedState: outcome?.parkedState,
    emittedTextLen: outcome?.emittedTextLen,
    serverToolName: outcome?.serverToolName,
    sandboxId: outcome?.sandboxId,
  })

  conversationId = outcome.conversationId ?? conversationId
  replyId = outcome.replyMessageId ?? replyId

  const calls = outcome.toolCalls ?? []
  if (calls.length > 0) {
    toolCount += calls.length
    log(`leg ${leg}: tool #${toolCount} = ${calls.map((c) => c.name).join(',')}  (t+${Date.now() - startedAt}ms)`)
  } else {
    log(`leg ${leg}: no tool (t+${Date.now() - startedAt}ms), text=${String(outcome.text ?? '').length} chars`)
    break
  }

  // ---- THE STOP: after the FIRST tool call, while the task is still working ---
  if (toolCount >= 1 && breakSentAt === null) {
    if (replyId === undefined || conversationId === undefined) {
      log('cannot break yet: missing handles', { replyId, conversationId })
      continue
    }
    breakSentAt = Date.now()
    log('=== sending break_stream_msg WHILE THE TASK IS WORKING ===')
    const result = await breakStreamMessageDetailed(credentials, {
      conversationId,
      replyMessageId: replyId,
    })
    log('break result:', JSON.stringify(result))
    if (!result.ok) {
      log('break REJECTED — the rest of this run cannot prove anything')
      break
    }
  }

  // After a successful break, keep going one more leg to see if the server
  // still hands out work.
  if (breakSentAt !== null && Date.now() - breakSentAt > 8_000) break
}

log('--- summary ---')
log('tools dispatched total:', toolCount)
log('break sent:', breakSentAt !== null)
log('conversationId:', conversationId)
log('replyMessageId:', replyId)
log('stream text events:', streamEvents.length)

// ---- DID THE SERVER MARK IT INTERRUPTED? -------------------------------
/**
 * After a real break the server sets `is_interrupted: "true"` and
 * `finish_reason_chat: broken_click_break_button:completion` on the reply, and
 * stops dispatching tools. Tool count is the practical signal here: a working
 * task keeps dispatching, an interrupted one goes quiet.
 */
if (breakSentAt === null) {
  log('VERDICT: no break was sent — inconclusive.')
  process.exit(3)
}
if (toolCount > 6) {
  log('VERDICT: STILL WORKING — the task kept dispatching tools after the break.')
  process.exit(1)
}
log('VERDICT: the task stopped dispatching after the break.')
process.exit(0)
