/**
 * The session key must not move when the Harness re-injects its own context.
 *
 * THE BUG THIS PINS, AND HOW IT LOOKED. DSH sends its machine context as `user`
 * messages — `runtime-context`, `skill-catalog`, `time-context`. `time-context`
 * carries a fresh timestamp EVERY TURN. The key was the hash of the first `user`
 * message, so it changed on every request and a suspended 「工作任务」 could never
 * be found again.
 *
 * The consequence was two contradictory screens at once:
 *
 *   DSH     — one tool ran, then `returned a completed response with no content`,
 *             retried five times, gave up.
 *   Doubao  — five minutes of 「工具调用 → 等待」 loops, ending in
 *             「本机连接断开了」.
 *
 * Both were right: DSH kept starting NEW tasks (each with a fresh unique key)
 * while the previous ones stayed alive upstream waiting for results that would
 * never be posted, because their pending entry had been filed under an older key.
 */
import { describe, expect, it } from 'vitest'
import { isInjectedUserMessage, sessionKeyOf } from '../src/doubao-session.ts'

describe('isInjectedUserMessage — the fresh-turn/stale-pending boundary', () => {
  it('classifies every known injected block as injected', () => {
    // These blocks are appended to EVERY request, including tool-result
    // continuations — they must never count as a real user turn.
    for (const content of [
      'Current runtime context',
      'Time sampled while preparing turn 60, step 1: 2026-11-26T18:41:55+08:00[Asia/Shanghai]',
      'Elapsed since the preceding model-visible message: 12m 21s.',
      'Available skills:',
      '<system-reminder>',
      '<available_skills>',
      '<mcp_catalog>',
      'You are an AI agent powered by DeepSeek Harness.',
    ]) {
      expect(isInjectedUserMessage({ role: 'user', content }), content).toBe(true)
    }
  })

  it('classifies XML-ish wrappers as injected', () => {
    expect(isInjectedUserMessage({ role: 'user', content: '<hindsight_knowledge>x' })).toBe(true)
    expect(isInjectedUserMessage({ role: 'user', content: '' })).toBe(true)
    expect(isInjectedUserMessage({ role: 'user', content: '   ' })).toBe(true)
  })

  it('keeps a real user turn as a real turn', () => {
    expect(isInjectedUserMessage({ role: 'user', content: '看看电脑多少内存' })).toBe(false)
    expect(isInjectedUserMessage({ role: 'user', content: '帮我查一下当前时间' })).toBe(false)
  })

  it('treats any known framework phrase as injected regardless of position', () => {
    // The markers are framework-specific phrases that cannot occur in ordinary
    // user text, so `includes` is safe and keeps the classification conservative.
    expect(isInjectedUserMessage({
      role: 'user',
      content: '帮我看看，Elapsed since the preceding 是什么意思',
    })).toBe(true)
  })

  it('is false for anything that is not a user message', () => {
    expect(isInjectedUserMessage({ role: 'tool', content: 'result' })).toBe(false)
    expect(isInjectedUserMessage({ role: 'assistant', content: 'answer' })).toBe(false)
    expect(isInjectedUserMessage(undefined)).toBe(false)
    expect(isInjectedUserMessage(null)).toBe(false)
  })
})

const USER = '看看电脑多少内存'

describe('sessionKeyOf ignores injected context', () => {
  it('is stable across turns whose time-context differs', () => {
    // The exact shape DSH sends: injected block first, the human's words after it.
    const first = [
      { role: 'user', content: 'Current runtime context\nTime sampled while preparing: 12:34:01' },
      { role: 'user', content: USER },
    ]
    const second = [
      { role: 'user', content: 'Current runtime context\nTime sampled while preparing: 12:35:47' },
      { role: 'user', content: USER },
      { role: 'assistant', content: '好的' },
      { role: 'tool', content: '16GB' },
    ]
    expect(sessionKeyOf(first)).toBe(sessionKeyOf(second))
  })

  it('skips an XML-wrapped context block', () => {
    const withBlock = [
      { role: 'user', content: '<system-reminder>tools changed</system-reminder>' },
      { role: 'user', content: USER },
    ]
    const plain = [{ role: 'user', content: USER }]
    expect(sessionKeyOf(withBlock)).toBe(sessionKeyOf(plain))
  })

  it('skips the skill catalogue and MCP listing', () => {
    const withCatalog = [
      { role: 'user', content: 'Available skills:\n- dsh-doc\n- office' },
      { role: 'user', content: 'The following MCP servers are available:\n- magpie-artifacts' },
      { role: 'user', content: USER },
    ]
    expect(sessionKeyOf(withCatalog)).toBe(sessionKeyOf([{ role: 'user', content: USER }]))
  })

  it('still separates two different chats', () => {
    // The whole point of the key: unrelated conversations must not share a task.
    const a = sessionKeyOf([{ role: 'user', content: '看看电脑多少内存' }])
    const b = sessionKeyOf([{ role: 'user', content: '列一下当前目录' }])
    expect(a).not.toBe(b)
  })

  it('falls back to the injected block when nothing else exists', () => {
    // Never undefined for a non-empty transcript: a keyed task needs SOME handle.
    expect(sessionKeyOf([{ role: 'user', content: 'Current runtime context' }])).toBeTypeOf('string')
  })
})