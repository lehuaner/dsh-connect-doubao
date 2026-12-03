/**
 * Composer dock tps must come from Doubao's own honest per-session window,
 * keyed by the real DSH session_id, not by the opaque transcript hash.
 */
import { describe, expect, it } from 'vitest'
import { DoubaoStatsTracker, type UsageBreakdown } from '../src/doubao-stats.ts'

const usage: UsageBreakdown = {
  promptTokens: 100,
  uncachedInputTokens: 100,
  cachedInputTokens: 0,
  completionTokens: 200,
  reasoningTokens: 0,
  answerTokens: 200,
  toolCallTokens: 0,
  totalTokens: 300,
  openai: { prompt_tokens: 100, completion_tokens: 200, total_tokens: 300 },
}

function record(tracker: DoubaoStatsTracker, sessionId: string, tpsTokens: number, decodeMs: number, at: number): void {
  tracker.recordSuccess({
    model: 'm',
    dshSessionId: sessionId,
    stream: true,
    continuation: false,
    usage: { ...usage, completionTokens: tpsTokens, totalTokens: 100 + tpsTokens },
    ttftMs: 100,
    durationMs: decodeMs,
    decodeMs,
    now: at,
  })
}

describe('per-DSH-session tps', () => {
  it('tracks each DSH session independently and exposes last/aggregate tps', () => {
    const tracker = new DoubaoStatsTracker()
    record(tracker, 'session-A', 200, 1000, 1)
    record(tracker, 'session-B', 100, 1000, 2)
    record(tracker, 'session-A', 400, 1000, 3)

    const view = tracker.snapshot()
    const a = view.bySessionId.find(e => e.sessionId === 'session-A')!
    const b = view.bySessionId.find(e => e.sessionId === 'session-B')!

    expect(a.turns).toBe(2)
    expect(a.lastTps).toBe(400)
    expect(a.tps).toBe(300) // (200 + 400) / 2s
    expect(b.turns).toBe(1)
    expect(b.lastTps).toBe(100)
    expect(b.tps).toBe(100)
  })

  it('omits turns with a collapsed decode window from the aggregate', () => {
    const tracker = new DoubaoStatsTracker()
    record(tracker, 's', 5000, 0, 1) // task burst: no usable window
    const view = tracker.snapshot()
    const entry = view.bySessionId.find(e => e.sessionId === 's')!
    expect(entry.lastTps).toBeNull()
    expect(entry.tps).toBeNull()
  })

  it('clears per-session readings on reset', () => {
    const tracker = new DoubaoStatsTracker()
    record(tracker, 's', 200, 1000, 1)
    tracker.reset(2)
    expect(tracker.snapshot().bySessionId).toEqual([])
  })
})
