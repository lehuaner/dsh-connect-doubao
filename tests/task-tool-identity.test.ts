/**
 * The tool result must be reported under the SERVER's tool name.
 *
 * WHAT WENT WRONG, AND WHY IT WAS SO CONFUSING. A task's `tool_call` arrives with
 * Doubao's own name (`Read`, `Bash`). The plugin maps it onto whatever the DSH
 * profile declares (`read`, `bash`) so the HOST can run it — that part is right.
 * But the `role: "tool"` message coming back carries the HOST's spelling, and the
 * result was being reported under THAT.
 *
 * The observable symptom was in the Doubao client: it said
 *
 *   「这台机器上 shell 工具这会儿调用不通」「暂时读不到」
 *
 * while the DSH side showed the tool had run and returned its result. Both were
 * true — the result had been posted against a tool name the server never issued,
 * so its dispatch stayed unanswered.
 */
import { describe, expect, it } from 'vitest'
import { taskToolCallToDshCall } from '../src/doubao-tools.ts'
import type { InboundTool } from '../src/doubao-tools.ts'

const declared: InboundTool[] = [
  { type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } } },
  { type: 'function', function: { name: 'bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
]

describe('server tool identity round trip', () => {
  it('maps the server name to the declared DSH tool', () => {
    const call = taskToolCallToDshCall('Read', { file_path: 'C:/Windows/WindowsUpdate.log' }, declared, 'server-1')
    // The HOST name — lowercase, exactly what the profile declared.
    expect(call?.name).toBe('read')
  })

  it('keeps the SERVER id, which the result is posted against', () => {
    const call = taskToolCallToDshCall('Read', { file_path: 'x' }, declared, 'server-abc')
    // `parseToolCalls` mints `call_<ts>_<n>`; submitting that upstream answered
    // 710010702 because the server had never issued it.
    expect(call?.id).toBe('server-abc')
  })

  it('does not rename the server tool, only the host one', () => {
    // The distinction this test protects: two different names for one call.
    const bash = taskToolCallToDshCall('Bash', { command: 'echo hi' }, declared, 'id-1')
    expect(bash?.name).toBe('bash')
    // Reporting `bash` back would leave `Bash` unanswered — which is precisely the
    // 「工具调用不通」 the user saw. The caller must report `Bash`.
    expect(bash?.name).not.toBe('Bash')
  })

  it('returns undefined when the profile declares no matching tool', () => {
    // Better to answer upstream with an error than to run the wrong tool.
    expect(taskToolCallToDshCall('WebFetch', { url: 'https://x' }, declared, 'id-2')).toBeUndefined()
  })
})