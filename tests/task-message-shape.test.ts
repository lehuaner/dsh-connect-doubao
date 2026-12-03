/**
 * What a 「工作任务」 request carries, and what it answers with.
 *
 * BOTH BUGS PINNED HERE WERE VISIBLE IN THE DOUBAO CLIENT, which is why they are
 * worth locking down:
 *
 *   1. THE MESSAGE BOX showed DSH's whole harness — system prompt, skill
 *      catalogue, MCP listing — because the chat path flattens the transcript into
 *      the single `text_block` and the task path inherited that. The real client
 *      sends ONE message containing only the sentence the user typed; everything
 *      else travels in `general_task_param.task_input_json` and `client_option`.
 *
 *   2. THE ANSWER WAS EMPTY. A task collects its answer itself rather than
 *      streaming deltas, and it never called `callbacks.onText`, so the host
 *      received `finish_reason: stop` with zero content and reported
 *      `returned a completed response with no content`.
 *
 * THE ENVELOPE SHAPE IS THE REAL CLIENT'S, FIELD FOR FIELD.
 *
 * The capture (`docs/豆包工作抓包_解析结果/120_POST_...chat_completion...`) shows
 * a task request carrying exactly these keys in `task_input_json`:
 *
 *   agents_md, schema_version, home_dir, project_context, pwsh_version,
 *   localConnectors
 *
 * An earlier build of this plugin sent `text`, `files` and `skills` as well.
 * `text` was an invention — the user's sentence travels in
 * `messages[].content_block[].content.text_block`, and the server does not read
 * a `text` key in this envelope. The extra keys are pinned away here so they
 * cannot creep back in.
 */
import { describe, expect, it } from 'vitest'
import { buildChatBody, buildGeneralTaskParam, buildTaskInputJson } from '../src/doubao-upstream.ts'

describe('task request carries only the user sentence', () => {
  it('puts the user text in the single message block', () => {
    // Exactly the captured shape: one entry, verbatim text.
    const body = buildChatBody('看下当前工作路径和电脑配置', {
      modelKey: '5',
      taskMode: true,
      workspace: 'C:/tmp/ws',
    })
    expect(body.messages).toHaveLength(1)
    const text = body.messages[0]!.content_block[0]!.content!.text_block!.text
    expect(text).toBe('看下当前工作路径和电脑配置')
    // The harness material must NOT be spliced into the message the user sees.
    expect(text).not.toMatch(/Available skills|MCP|You are an AI agent/)
  })

  it('carries exactly the captured keys in task_input_json', () => {
    const input = buildTaskInputJson('hi', {
      connectors: ['magpie-artifacts'],
    })
    // The real client's six keys. A missing one makes the runtime plan against
    // a machine description that is not there; an EXTRA one is a key the server
    // has never seen from the app.
    expect(Object.keys(input).sort()).toEqual([
      'agents_md', 'home_dir', 'localConnectors',
      'project_context', 'pwsh_version', 'schema_version',
    ].sort())
    // Client's own protocol literals — not preferences.
    expect(input.schema_version).toBe(1)
    expect(input.agents_md).toEqual({ files: [], state: 2 })
    // Connectors travel here, so the message can stay clean.
    expect(input.localConnectors).toEqual(['magpie-artifacts'])
    // The user's sentence does NOT live here — it lives in `messages`.
    expect(input.text).toBeUndefined()
    expect(input.skills).toBeUndefined()
    expect(input.files).toBeUndefined()
  })

  it('declares the workspace in project_context.folders, the captured way', () => {
    const input = buildTaskInputJson('hi', {
      workspace: 'D:\\Code\\Project\\未知\\dsh-plugins',
    })
    const ctx = input.project_context as Record<string, unknown>
    // The captured client, pointed at a real project folder, sends exactly this.
    expect(ctx.project_name).toBe('dsh-plugins')
    expect(ctx.projectUserRole).toBe('owner')
    expect(ctx.folders).toEqual([
      {
        folder_name: 'dsh-plugins',
        path: 'D:\\Code\\Project\\未知\\dsh-plugins',
        is_primary: true,
      },
    ])
  })

  it('leaves project_context empty when there is no workspace', () => {
    const input = buildTaskInputJson('hi', {})
    expect(input.project_context).toEqual({})
  })

  it('sends the envelope inside general_task_param so the runtime reads it', () => {
    const body = buildChatBody('hi', { modelKey: '5', taskMode: true, workspace: 'C:/tmp/ws' })
    const gtp = body.option.general_task_param as Record<string, unknown>
    expect(typeof gtp.task_input_json).toBe('string')
    // A JSON STRING, as the client sends it — a nested object is a shape the
    // server never sees from the app.
    const parsed = JSON.parse(gtp.task_input_json as string) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual([
      'agents_md', 'home_dir', 'localConnectors',
      'project_context', 'pwsh_version', 'schema_version',
    ].sort())
    expect(gtp.runtime_type).toBe(2)
  })
})

describe('general_task_param matches the captured client', () => {
  const param = buildGeneralTaskParam('msg-1', 'D:\\Code\\Project\\未知\\dsh-plugins', 'hi')

  it('carries the keys the real client sends', () => {
    expect(Object.keys(param).sort()).toEqual([
      'action', 'client_option', 'runtime_type', 'server_do_compare',
      'agent_task_param', 'task_input_json', 'thread_local_message_id',
    ].sort())
    expect(param.action).toBe(0)
    expect(param.server_do_compare).toBe(true)
    expect(param.runtime_type).toBe(2)
  })

  it('does not carry the keys the real client never sends', () => {
    // `agent_task_param_change` and `need_modify_conversation` were invented by
    // an earlier build. The captured client sends neither, and a key the server
    // has never seen is a risk-control signal, not a compatibility aid.
    expect(param.agent_task_param_change).toBeUndefined()
    expect(param.need_modify_conversation).toBeUndefined()
  })

  it('pairs sandbox_id with sandbox_env_id in client_option', () => {
    const co = param.client_option as Record<string, unknown>
    // The instance and the environment it belongs to.
    expect(String(co.sandbox_id)).toMatch(/^sandbox-[0-9a-f-]{36}$/)
    expect(String(co.sandbox_env_id)).toMatch(/^[0-9a-f-]{36}$/)
    expect(co.sandbox_env_id).not.toBe(co.sandbox_id)
    expect(co.workspace).toBe('D:\\Code\\Project\\未知\\dsh-plugins')
  })

  it('names the workspace folder in agent_task_param.folder_name', () => {
    const atp = param.agent_task_param as Record<string, unknown>
    // The capture shows the LAST segment of the workspace, and "" for a
    // workspace that has no folder of its own.
    expect(atp.folder_name).toBe('dsh-plugins')
    expect(atp.workspace).toBe('D:\\Code\\Project\\未知\\dsh-plugins')
  })
})
