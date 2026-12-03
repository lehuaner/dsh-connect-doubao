/**
 * The session's real working directory, read out of the transcript.
 *
 * WHY THIS EXISTS. A 「工作任务」 turn declares a workspace to the Doubao
 * server, and the plugin used to declare `process.cwd()` — the DSH HOST's
 * start-up directory. Under the Desktop shell the Host is spawned with `cwd`
 * set to the PROFILE directory (`~/.dsh/profiles/desktop`), so Doubao was told
 * the workspace was the profile folder and answered accordingly, while the
 * session's actual cwd was a project directory.
 *
 * The Harness contributes the working directory as user context, so it is
 * already in the transcript. These tests pin the extraction and — just as
 * importantly — the cases where it must NOT fire.
 *
 * THE EXACT FORMAT. The working-directory service renders the line as
 *
 *   `Current working directory: ${JSON.stringify(path)}.`
 *
 * (verified in the Harness source), so the real text is
 * `Current working directory: "D:\\Code\\Project\\未知\\dsh-plugins".` — the
 * path is JSON-QUOTED and the sentence ends with a period. Both are
 * presentation: keeping them would declare a workspace that does not exist.
 */
import { describe, expect, it } from 'vitest'
import { sessionCwdOf } from '../src/doubao-session.ts'

/** The shape the Harness actually sends: a `<system-reminder>` user message. */
const RUNTIME_CONTEXT = [
  '<system-reminder>',
  'This information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.',
  '',
  'Current working directory: "D:\\Code\\Project\\未知\\dsh-plugins".',
  'Current DSH file policy: danger-full-access. The DSH file sandbox does not restrict file modifications by available operations.',
  '</system-reminder>',
].join('\n')

describe('sessionCwdOf', () => {
  it('reads the working directory the Harness contributes', () => {
    expect(sessionCwdOf([{ role: 'user', content: RUNTIME_CONTEXT }]))
      .toBe('D:\\Code\\Project\\未知\\dsh-plugins')
  })

  it('strips the quotes and the sentence period', () => {
    // The Harness renders `Current working directory: <JSON-quoted path>.`
    // Keeping the quotes or the period would make the declared workspace a
    // directory that does not exist.
    expect(sessionCwdOf([{ role: 'user', content: 'Current working directory: "D:\\work".' }]))
      .toBe('D:\\work')
  })

  it('reads a quoted path without a trailing period', () => {
    expect(sessionCwdOf([{ role: 'user', content: 'Current working directory: "D:\\work"' }]))
      .toBe('D:\\work')
  })

  it('reads an unquoted path and drops the period', () => {
    expect(sessionCwdOf([{ role: 'user', content: 'Current working directory: D:\\work.' }]))
      .toBe('D:\\work')
  })

  it('finds it among the other user messages', () => {
    const messages = [
      { role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.' },
      { role: 'user', content: '你好，你知道你当前工作的工作区吗' },
      { role: 'user', content: RUNTIME_CONTEXT },
      { role: 'user', content: 'Time sampled while preparing turn 2, step 52: 2026-12-03T00:14:07+08:00[Asia/Shanghai]' },
    ]
    expect(sessionCwdOf(messages)).toBe('D:\\Code\\Project\\未知\\dsh-plugins')
  })

  it('keeps a path that contains spaces intact', () => {
    const text = 'Current working directory: "D:\\Code\\Project\\未知\\my project".'
    expect(sessionCwdOf([{ role: 'user', content: text }])).toBe('D:\\Code\\Project\\未知\\my project')
  })

  it('stops at the end of the line', () => {
    // The working directory line is followed by other context; only the path
    // belongs to it.
    const text = 'Current working directory: "D:\\work".\nCurrent DSH file policy: read-only.'
    expect(sessionCwdOf([{ role: 'user', content: text }])).toBe('D:\\work')
  })

  it('returns undefined when the transcript carries no such line', () => {
    expect(sessionCwdOf([{ role: 'user', content: '你好' }])).toBeUndefined()
    expect(sessionCwdOf([])).toBeUndefined()
    expect(sessionCwdOf(undefined)).toBeUndefined()
  })

  it('ignores a non-user message that mentions the marker', () => {
    expect(sessionCwdOf([{ role: 'assistant', content: 'Current working directory: "D:\\nope".' }]))
      .toBeUndefined()
  })

  it('ignores a line with no path after it', () => {
    expect(sessionCwdOf([{ role: 'user', content: 'Current working directory:' }])).toBeUndefined()
    expect(sessionCwdOf([{ role: 'user', content: 'Current working directory: ""' }])).toBeUndefined()
  })

  it('reads a POSIX path too', () => {
    expect(sessionCwdOf([{ role: 'user', content: 'Current working directory: "/home/me/project".' }]))
      .toBe('/home/me/project')
  })
})
