/**
 * Cancellation reaches the upstream socket, and a silent stream has a way out.
 *
 * The response object is faked down to the four members the lifecycle touches;
 * the point is the contract, not HTTP plumbing: a client that leaves aborts the
 * turn, a response that already finished does not, and a stream that stops
 * sending is aborted after the idle window instead of holding the request open
 * until the host gives up.
 */
import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { sessionKeyOf } from '../src/doubao-session.ts'
import { isCompactionSummarization, isTitleGeneration, titleFromGenerationRequest, createRequestLifecycle } from '../src/doubao-shim.ts'

class FakeResponse extends EventEmitter {
  writableEnded = false
  destroyed = false
}

function fakeRes(): { res: ServerResponse; fake: FakeResponse } {
  const fake = new FakeResponse()
  return { res: fake as unknown as ServerResponse, fake }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(() => {
  vi.useRealTimers()
})

describe('request lifecycle', () => {
  it('aborts upstream when the client hangs up', () => {
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 10_000 })
    expect(lifecycle.signal.aborted).toBe(false)

    fake.emit('close')
    expect(lifecycle.signal.aborted).toBe(true)
    expect(lifecycle.clientGone()).toBe(true)
    lifecycle.release()
  })

  it('does not abort when close follows a finished response', () => {
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 10_000 })
    // The normal path: the response ends, then Node closes it.
    fake.writableEnded = true
    fake.emit('close')
    expect(lifecycle.signal.aborted).toBe(false)
    expect(lifecycle.clientGone()).toBe(false)
  })

  it('gives up on a stream that stops sending', async () => {
    const { res } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 5 })
    await sleep(20)
    expect(lifecycle.signal.aborted).toBe(true)
    expect((lifecycle.signal.reason as Error).message).toMatch(/没有返回任何数据/)
    lifecycle.release()
  })

  it('keeps waiting while upstream keeps talking', () => {
    vi.useFakeTimers()
    const { res } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 20 })
    // A delta every 5ms is proof of life; fake timers keep this assertion
    // independent of the host test runner's scheduling latency.
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(5)
      expect(lifecycle.signal.aborted).toBe(false)
      lifecycle.onActivity()
    }
    lifecycle.release()
    vi.advanceTimersByTime(30)
    // release disarms: nothing fires after the request is over.
    expect(lifecycle.signal.aborted).toBe(false)
  })

  it('stops listening once released', () => {
    const { res, fake } = fakeRes()
    const lifecycle = createRequestLifecycle(res, { idleMs: 10_000 })
    lifecycle.release()
    fake.emit('close')
    expect(lifecycle.signal.aborted).toBe(false)
  })
})
describe('DSH compaction summarization must not touch conversation continuity', () => {
  it('detects the fixed summarization system prompt', () => {
    const messages = [
      { role: 'system', content: 'Output EXACTLY the Markdown structure below:\n\n## Primary Request and Intent\n- goals\n\n## Key Technical Concepts\n- things' },
      { role: 'user', content: 'summarize the conversation above' },
    ]
    expect(isCompactionSummarization(messages)).toBe(true)
  })

  it('does not flag an ordinary work turn', () => {
    expect(isCompactionSummarization([
      { role: 'system', content: 'You are an AI agent.' },
      { role: 'user', content: '看看电脑多少内存' },
    ])).toBe(false)
    expect(isCompactionSummarization(undefined)).toBe(false)
  })

  it('does not flag a user quote that merely mentions the heading', () => {
    // Only a SYSTEM message carrying BOTH headings identifies the summarizer.
    expect(isCompactionSummarization([
      { role: 'user', content: '请解释 ## Primary Request and Intent 是什么意思' },
    ])).toBe(false)
  })
})
describe('session title generation detection', () => {
  it('detects DSH title-generation requests', () => {
    expect(isTitleGeneration([
      { role: 'system', content: 'Create a concise title for an AI coding-assistant session from the supplied human messages. Return only the title...' },
      { role: 'user', content: 'Generate the session title from this JSON array of human messages: [...]' },
    ])).toBe(true)
  })

  it('does not flag compaction or ordinary turns', () => {
    expect(isTitleGeneration([
      { role: 'system', content: 'You are now acting as a compaction engine...' },
    ])).toBe(false)
    expect(isTitleGeneration([
      { role: 'user', content: '看看电脑多少内存' },
    ])).toBe(false)
    expect(isTitleGeneration(undefined)).toBe(false)
  })
})
describe('compaction detection — the instruction is a USER message', () => {
  it('detects the instruction when it arrives as the final user turn', () => {
    // Measured 2026-12-01: DSH appends the compaction instruction as the LAST
    // user message, not as a system prompt. Checking only `role === 'system'`
    // let every compaction reach Doubao (35897 tokens on one session).
    expect(isCompactionSummarization([
      { role: 'system', content: 'You are an AI agent.' },
      { role: 'user', content: '修复收藏数当前常驻-的问题' },
      { role: 'user', content: 'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE...' },
    ])).toBe(true)
  })

  it('still detects it when the host sends it as a system prompt', () => {
    expect(isCompactionSummarization([
      { role: 'system', content: 'You are now acting as a compaction engine for this AI coding assistant.' },
    ])).toBe(true)
  })

  it('does not flag an ordinary work turn', () => {
    expect(isCompactionSummarization([
      { role: 'user', content: '查看当前切剧/切换下一集时，信息的获取是否统一' },
    ])).toBe(false)
    expect(isCompactionSummarization(undefined)).toBe(false)
  })
})
describe('titleFromGenerationRequest', () => {
  it('extracts the user message even on the first turn (no conversation id yet)', () => {
    const msgs = [
      { role: 'system', content: 'Create a concise title for an AI coding-assistant session...' },
      { role: 'user', content: 'Generate the session title from this JSON array of human messages:\n[{"seq":10,"text":"查看当前切剧/切换下一集时，信息的获取是否统一"}]' },
    ]
    expect(isTitleGeneration(msgs)).toBe(true)
    expect(titleFromGenerationRequest(msgs)).toBe('查看当前切剧/切换下一集时，信息的获取是否统一')
  })

  it('preserves the exact text so the session key still matches', () => {
    const msgs = [{ role: 'user', content: 'Generate the session title from this JSON array of human messages:\n[{"seq":1,"text":"line1\\nline2"}]' }]
    // Newlines are kept: normalising them would hash to a different sessionKey.
    expect(titleFromGenerationRequest(msgs)).toBe('line1\nline2')
    const long = '很长'.repeat(40)
    expect(titleFromGenerationRequest([{ role: 'user', content: `[{"text":"${long}"}]` }])?.length).toBe(80)
  })
})
describe('title request → work session key chain', () => {
  it('finds the work session key from the embedded user message', () => {
    const userText = '你找到当前dsh实装的分类插件，并阅读相关代码'
    const workKey = sessionKeyOf([{ role: 'user', content: userText }])
    const titleMsgs = [{ role: 'user', content: `Generate the session title from this JSON array of human messages:\n[{"seq":1,"text":${JSON.stringify(userText)}}]` }]
    const extracted = titleFromGenerationRequest(titleMsgs)
    expect(extracted).toBe(userText)
    expect(sessionKeyOf([{ role: 'user', content: extracted! }])).toBe(workKey)
  })
})