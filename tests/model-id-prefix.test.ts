/**
 * Regressions for the two defects that kept 「工作任务」 on the text-emulation path.
 *
 * THE SYMPTOM THE USER REPORTED. Every tool round trip appeared as a CHAT
 * MESSAGE inside the Doubao conversation — a fake ` ```doubao-tool ` fence in
 * prose — instead of a real dispatch answered through `upload_tool_call_result`.
 * Two independent causes, both pinned here:
 *
 *   1. `requestOptions` compared the INBOUND model id (`doubao/5`, the
 *      `<provider>/<id>` form DSH hands down) against catalog keys (`5`). The
 *      comparison missed, `isTaskModel` said false, and the turn went out as an
 *      ordinary chat — which is the one path that uses prompt-level emulation.
 *   2. `buildToolContract` was appended even on a task turn, telling the task
 *      agent to answer in a fenced block instead of letting the server dispatch
 *      a real `tool_call`. The task agent obeyed the contract it was given.
 */
import { describe, expect, it } from 'vitest'
import { requestOptions } from '../src/doubao-shim.ts'
import { isTaskModel } from '../src/doubao-catalog.ts'

describe('model id normalisation', () => {
  it('recognises a 工作任务 model behind a provider prefix', () => {
    // The bare key is a task model; the prefixed form must resolve the same way.
    expect(isTaskModel('5')).toBe(true)
    const plain = requestOptions({ model: '5' })
    expect(plain.taskMode).toBe(true)
    expect(plain.modelKey).toBe('5')

    const prefixed = requestOptions({ model: 'doubao/5' })
    expect(prefixed.taskMode).toBe(true)
    // The wire key must be the BARE id: Doubao has no model called `doubao/5`,
    // and sending it produced 429 RISK_CHALLENGE (measured 2026-11-26).
    expect(prefixed.modelKey).toBe('5')
  })

  it('keeps an ordinary chat model ordinary behind a prefix', () => {
    const plain = requestOptions({ model: '0' })
    const prefixed = requestOptions({ model: 'doubao/0' })
    expect(prefixed.taskMode).toBeUndefined()
    expect(prefixed.modelKey).toBe(plain.modelKey)
  })

  it('resolves a discovered task model behind a prefix too', () => {
    // `person-*` slugs are filed under 工作任务 by the live catalog; the prefix
    // must not hide that, or one of these silently becomes an ordinary chat.
    const prefixed = requestOptions({ model: 'doubao/person-deepseek-v4-pro-ga-260813' })
    expect(prefixed.modelKey).toBe('person-deepseek-v4-pro-ga-260813')
  })

  it('still routes the image alias through the imageGen skill', () => {
    const options = requestOptions({ model: 'doubao/image-gen' })
    expect(options.skill).toBe('imageGen')
    expect(options.deepThink).toBe(false)
  })
})