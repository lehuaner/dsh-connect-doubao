/**
 * Check-in through the real Doubao page (CDP).
 *
 * ## Why the plain HTTP call cannot work
 *
 * `POST /alice/ug/campaign/landing/checkin` is a WEB endpoint guarded by the
 * `a_bogus` request signature — a per-request value the official page computes
 * in JavaScript. Measured 2026-12-02: three parameter variations (plugin
 * defaults, with `web_tab_id`, and byte-for-byte the captured query) all
 * returned `710010702 系统错误`, while the capture that carried `a_bogus`
 * succeeded. Re-implementing that signature is a moving target, so instead we
 * ask the REAL page to send the request: it computes its own signature, and we
 * only read the JSON back.
 *
 * ## Requirements
 *
 * A running Chromium with remote debugging, signed in to Doubao — exactly what
 * the browser relay already needs (`~/.dsh/doubao-browser-relay.json`, port
 * 9222 by default). When that is not available the caller falls back to the
 * direct call and reports the failure honestly.
 *
 * @module dsh-connect-doubao/checkin-cdp
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

interface CdpTarget {
  type?: string
  url?: string
  webSocketDebuggerUrl?: string
}

interface RelayConfig {
  enabled?: boolean
  port?: number
}

function relayPort(): number {
  try {
    const raw = readFileSync(join(homedir(), '.dsh', 'doubao-browser-relay.json'), 'utf8')
    const parsed = JSON.parse(raw) as RelayConfig
    const port = parsed.port
    if (typeof port === 'number' && Number.isFinite(port) && port > 0) return port
  } catch {
    /* fall through to the default */
  }
  return 9222
}

/** List CDP targets on the configured port. */
async function listTargets(port: number): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${String(port)}/json/list`)
  if (!response.ok) throw new Error(`CDP list failed with HTTP ${String(response.status)}`)
  return await response.json() as CdpTarget[]
}

/**
 * Minimal CDP session: connect, evaluate one expression, close.
 *
 * `Runtime.evaluate` with `awaitPromise` is enough — the page does the fetch and
 * we receive its JSON result.
 */
async function evaluateOnPage(wsUrl: string, expression: string, timeoutMs: number): Promise<unknown> {
  const socket = new WebSocket(wsUrl)
  return await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      try { socket.close() } catch { /* already closed */ }
      reject(new Error('CDP evaluate timed out'))
    }, timeoutMs)
    const finish = (fn: () => void): void => {
      clearTimeout(timer)
      try { socket.close() } catch { /* already closed */ }
      fn()
    }
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true,
        },
      }))
    })
    socket.addEventListener('message', (event: MessageEvent) => {
      let parsed: {
        id?: number
        result?: { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }
        error?: { message?: string }
      }
      try {
        parsed = JSON.parse(String((event as { data?: unknown }).data))
      } catch {
        return
      }
      if (parsed.id !== 1) return
      if (parsed.error !== undefined) {
        finish(() => reject(new Error(parsed.error?.message ?? 'CDP error')))
        return
      }
      const details = parsed.result?.exceptionDetails
      if (details !== undefined) {
        finish(() => reject(new Error(details.exception?.description ?? details.text ?? 'page threw')))
        return
      }
      finish(() => resolve(parsed.result?.result?.value))
    })
    socket.addEventListener('error', () => {
      finish(() => reject(new Error('CDP socket error')))
    })
  })
}

/**
 * The in-page expression.
 *
 * ORDER MATTERS. The captured client reports the button click FIRST
 * (`/alice/ug/campaign/landing/report` with `biz_event_name: "check_in"`), and
 * only then calls `/checkin`. Measured 2026-12-02: calling `/checkin` alone —
 * from the real signed-in page, so the signature was genuine — still answered
 * `710010702 系统错误`. The report is the handshake that makes the claim valid.
 */
const CHECKIN_EXPRESSION = `(async () => {
  const cardId = 'c_6320330011b36879d501378e74b24f31'
  const reportBody = {
    event_type: 'user_operate',
    biz_event_name: 'check_in',
    card_event: {
      card_id: cardId,
      button_id: 'checkin',
      event_id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()),
    },
  }
  let reportStatus = 0
  try {
    const rep = await fetch('/alice/ug/campaign/landing/report', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reportBody),
    })
    reportStatus = rep.status
    await rep.text()
  } catch (e) {
    reportStatus = -1
  }
  const res = await fetch('/alice/ug/campaign/landing/checkin', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scene: 'pc_incentive_task_mvp_v3' }),
  })
  const text = await res.text()
  try { return { status: res.status, reportStatus, body: JSON.parse(text) } }
  catch { return { status: res.status, reportStatus, body: null, raw: text.slice(0, 400) } }
})()`

export interface CdpCheckinOutcome {
  /** The parsed response body, when the page returned JSON. */
  body: Record<string, unknown> | null
  /** HTTP status the page observed. */
  status: number
  /** Why it failed, or null. */
  error: string | null
}

/**
 * Run the check-in inside the signed-in Doubao page.
 *
 * Returns `{ error }` rather than throwing when no page is reachable, so the
 * caller can fall back without a try/catch around every call site.
 */
export async function runCheckinViaPage(timeoutMs = 20_000): Promise<CdpCheckinOutcome> {
  const port = relayPort()
  let targets: CdpTarget[]
  try {
    targets = await listTargets(port)
  } catch (error: unknown) {
    return { body: null, status: 0, error: `no CDP endpoint on port ${String(port)}: ${(error as Error)?.message ?? ''}` }
  }
  const page = targets.find((t) => t.type === 'page'
    && typeof t.url === 'string'
    && /doubao\.com/i.test(t.url)
    && typeof t.webSocketDebuggerUrl === 'string')
  if (page?.webSocketDebuggerUrl === undefined) {
    return { body: null, status: 0, error: 'no Doubao page found over CDP' }
  }
  try {
    const value = await evaluateOnPage(page.webSocketDebuggerUrl, CHECKIN_EXPRESSION, timeoutMs) as
      | { status?: number; body?: Record<string, unknown> | null; raw?: string }
      | undefined
    const status = typeof value?.status === 'number' ? value.status : 0
    const body = value?.body ?? null
    if (body === null) {
      return { body: null, status, error: `page returned no JSON${value?.raw !== undefined ? `: ${value.raw.slice(0, 120)}` : ''}` }
    }
    return { body, status, error: null }
  } catch (error: unknown) {
    return { body: null, status: 0, error: (error as Error)?.message ?? 'CDP evaluate failed' }
  }
}
