/**
 * END-TO-END: does a client cancellation interrupt the Doubao reply?
 *
 * Verified piecewise for hours and still broken in the host: the reply id
 * arrived, the socket closed, nothing was sent to Doubao. Only driving the real
 * shim over real HTTP catches that.
 *
 * The test speaks to a real `createDoubaoShim` exactly as DSH does, aborts the
 * request mid-task (what the host does on stop), and asserts that
 * `break_stream_msg` was actually issued upstream.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDoubaoShim } from '../src/doubao-shim.ts'

interface Call {
  url: string
  body: unknown
}

const realFetch = globalThis.fetch

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** SSE stream: heartbeat, then the ACK that carries the reply id. */
function sse(): ReadableStream<Uint8Array> {
  const frames = [
    'id: 0\nevent: SSE_HEARTBEAT\ndata: {}\n\n',
    'id: 0\nevent: SSE_ACK\ndata: {"query_list":[{"question_id":"63601910963075330"}],"ack_client_meta":{"conversation_id":"38456868104685826"}}\n\n',
  ]
  const enc = new TextEncoder()
  let n = 0
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (n < frames.length) {
        c.enqueue(enc.encode(frames[n]!))
        n += 1
        return
      }
      return new Promise(() => {})
    },
  })
}

/** One `tool_local/msg/ack` reply dispatching a Bash call. */
function toolAck(): Response {
  return json({
    code: 0,
    data: {
      msgs: [{
        seq: 3,
        msg_type: 6002,
        body: {
          tool_call: {
            id: 'call-1',
            name: 'Bash',
            arguments: JSON.stringify({ command: 'echo hi' }),
            agent_meta: {
              conversation_id: '38456868104685826',
              sandbox_id: 'sandbox-1',
              seq: 3,
            },
          },
        },
      }],
    },
  })
}

describe('E2E: a client cancellation interrupts the Doubao reply', () => {
  let upstream: Call[] = []
  let breaks: Call[] = []

  beforeEach(() => {
    upstream = []
    breaks = []
    vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
      const url = String(input)
      // Only DOUBAO is mocked; our own loopback server passes through.
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return realFetch(input as never, init)
      }
      let body: unknown
      try {
        body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      } catch {
        body = undefined
      }
      if (url.includes('break_stream_msg')) {
        breaks.push({ url, body })
        return Promise.resolve(json({ cmd: 2240, status_code: 0, status_desc: 'OK', downlink_body: null }))
      }
      upstream.push({ url, body })
      if (url.includes('chat/completion')) {
        return Promise.resolve(new Response(sse(), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }))
      }
      if (url.includes('tool_local/msg/ack')) return Promise.resolve(toolAck())
      return Promise.resolve(json({ code: 0, status_code: 0 }))
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('sends break_stream_msg when the client aborts mid-task', async () => {
    const shim = createDoubaoShim({
      resolveCredentials: () => ({
        header: 'sessionid=test; ttwid=test',
        pairs: new Map([['sessionid', 'test'], ['ttwid', 'test']]),
        ok: true,
      }),
    } as never)

    try {
      const base = await shim.baseUrl()
      expect(base).toBeTruthy()

      const controller = new AbortController()
      const pending = realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${shim.token()}`,
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: '5',
          stream: true,
          messages: [{ role: 'user', content: '运行一个命令' }],
          tools: [{ type: 'function', function: { name: 'Bash', parameters: { type: 'object', properties: {} } } }],
        }),
      }).catch(() => undefined)

      // Let the turn dispatch its tool and park.
      await new Promise((r) => setTimeout(r, 3_000))

      controller.abort()
      await pending
      await new Promise((r) => setTimeout(r, 1_500))

      expect(upstream.length).toBeGreaterThan(0)
      expect(breaks.length).toBeGreaterThan(0)

      const uplink = (breaks[0]!.body as {
        uplink_body?: {
          break_stream_msg_uplink_body?: {
            reply_msg_id?: string
            conversation_id?: string
            break_reason?: number
          }
        }
      })?.uplink_body?.break_stream_msg_uplink_body
      expect(uplink?.reply_msg_id).toBe('63601910963075330')
      expect(uplink?.conversation_id).toBe('38456868104685826')
      expect(uplink?.break_reason).toBe(7)
    } finally {
      await shim.close().catch(() => {})
    }
  }, 30_000)
})
