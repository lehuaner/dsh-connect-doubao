/**
 * END-TO-END: 分支（fork）接入豆包插件。
 *
 * 一个 DSH fork 出来的子会话，开场消息和父会话完全一样、只是 transcript 更长。
 * 插件若不做任何事，子会话的第一轮会被当作父会话的续接，追加进父会话的
 * 豆包 conversation —— 这正是要修的 bug。
 *
 * 本测试走真实的 createDoubaoShim（和 DSH 一样通过 loopback HTTP 打 shim），
 * 只 mock 豆包上游，断言：
 *   1. 子会话首轮发出 `im/conversation/create`，cmd 1100、带
 *      source_conversation_id / source_message_id / fork_type: 0；
 *   2. 随后的 chat/completion 用分支返回的新 conversation_id 续接，
 *      need_create_conversation: false；
 *   3. 没有 noteFork 的会话不会触发分支创建（enable rule 的 shim 侧）；
 *   4. branchGate 只对本插件 provider 放行。
 *
 * 断言全部基于真实抓包 `docs/豆包分支_解析结果/031_…im_conversation_create`
 * 里的字段值。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDoubaoShim } from '../src/doubao-shim.ts'
import { branchGate, buildBranchCreateBody, planBranchTurn, selectBranchSource } from '../src/doubao-branch.ts'

const realFetch = globalThis.fetch

/** 抓包里的真实 id。 */
const PARENT_CONV = '38457963717297154'
const SOURCE_MSG = '63603016243835394'
const BRANCH_CONV = '38457812034871042'

interface Call { url: string; body: any }

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** 一个会自然结束的豆包 SSE 流：ACK + 一个文本块。 */
function chatSse(): ReadableStream<Uint8Array> {
  const frames = [
    `id: 0\nevent: SSE_ACK\ndata: ${JSON.stringify({
      query_list: [{ question_id: SOURCE_MSG }],
      ack_client_meta: { conversation_id: BRANCH_CONV },
    })}\n\n`,
    `id: 1\nevent: STREAM_CHUNK\ndata: ${JSON.stringify({
      content: { content_block: [{ block_type: 10000, text_block: { text: '分支回答' } }] },
      ext: {},
    })}\n\n`,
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
      c.close()
    },
  })
}

describe('E2E: 豆包分支接入', () => {
  let creates: Call[] = []
  let chats: Call[] = []
  let savedHome: string | undefined
  let savedUserProfile: string | undefined
  let home = ''

  beforeEach(() => {
    // BranchStore / ConversationStore 持久化到 ~/.dsh；用临时 home 隔离。
    savedHome = process.env.HOME
    savedUserProfile = process.env.USERPROFILE
    home = mkdtempSync(join(tmpdir(), 'dsh-doubao-branch-e2e-'))
    process.env.HOME = home
    process.env.USERPROFILE = home

    creates = []
    chats = []
    vi.stubGlobal('fetch', (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('127.0.0.1') || url.includes('localhost')) {
        return realFetch(input as never, init)
      }
      let body: any
      try {
        body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
      } catch {
        body = undefined
      }
      if (url.includes('/im/conversation/create')) {
        creates.push({ url, body })
        return Promise.resolve(json({
          cmd: 1100,
          status_code: 0,
          status_desc: 'OK',
          downlink_body: {
            create_conv_downlink_body: {
              conversation_info: {
                conversation_id: BRANCH_CONV,
                extra: JSON.stringify({
                  fork_from_conversation_id: PARENT_CONV,
                  source_message_id: SOURCE_MSG,
                  fork_seq: '2',
                }),
              },
            },
          },
        }))
      }
      if (url.includes('/chat/completion')) {
        chats.push({ url, body })
        return Promise.resolve(new Response(chatSse(), {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }))
      }
      // quota 及其它上游：非耗尽的空响应。
      return Promise.resolve(json({ code: 0, status_code: 0 }))
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    rmSync(home, { recursive: true, force: true })
  })

  function makeShim() {
    const pairs = new Map([
      ['sessionid', 'test'], ['sessionid_ss', 'test'],
      ['sid_tt', 'test'], ['uid_tt', 'test'], ['uid_tt_ss', 'test'],
      ['ttwid', 'test'],
    ])
    return createDoubaoShim({
      resolveCredentials: () => ({
        header: Array.from(pairs, ([k, v]) => `${k}=${v}`).join('; '),
        pairs,
        ok: true,
      }),
    } as never)
  }

  it('fork 子会话首轮发出分支创建请求，并用新 conversation_id 续接', async () => {
    const shim = makeShim()
    try {
      // 父会话跑过一轮豆包，记录了 thread；随后用户 fork 出子会话。
      shim.branches().rememberTurn('parent-session', PARENT_CONV, 2, { replyMessageId: SOURCE_MSG })
      shim.branches().noteFork('child-session', 'parent-session', {
        sourceConversationId: PARENT_CONV,
        sourceMessageId: SOURCE_MSG,
        inheritedMessages: 2,
      })

      const base = await shim.baseUrl()
      const res = await realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${shim.token()}`,
          // pi-ai 的 session-affinity 头：SHIM 靠它区分父子会话。
          'session_id': 'child-session',
        },
        body: JSON.stringify({
          // 普通对话模型：工作任务模型（'5'）会进入 tool_local 轮询，
          // 与本测试要验证的分支创建路径无关。
          model: '0',
          stream: true,
          messages: [
            { role: 'user', content: '起始问题' },
            { role: 'assistant', content: '父会话的回答' },
            { role: 'user', content: '分支的新问题' },
          ],
        }),
      })
      await res.text()

      // 1) 分支创建请求：逐字段对照真实抓包。
      expect(creates.length).toBe(1)
      const create = creates[0]!.body
      expect(create.cmd).toBe(1100)
      expect(create.version).toBe('1')
      const uplink = create.uplink_body?.create_conv_uplink_body
      expect(uplink.conversation_type).toBe(3)
      expect(uplink.conversation_scene).toBe(5)
      expect(uplink.source_conversation_id).toBe(PARENT_CONV)
      expect(uplink.source_message_id).toBe(SOURCE_MSG)
      expect(uplink.fork_type).toBe(0)
      expect(uplink.participant_list[0].user_id).toBe('7338286299411103781')
      expect(uplink.ext.model_item_key).toBeTruthy()
      expect(uplink.ext.mode_id).toBe('1') // 普通对话模型 '0' 的 mode_id

      // 2) 后续对话续接分支自己的会话，而不是父会话。
      expect(chats.length).toBeGreaterThan(0)
      const chat = chats[0]!.body
      expect(chat.client_meta.conversation_id).toBe(BRANCH_CONV)
      expect(chat.option.need_create_conversation).toBe(false)

      // 3) 一次 fork 只创建一次分支。
      expect(shim.branches().pendingCount).toBe(0)
    } finally {
      await shim.close().catch(() => {})
    }
  })

  it('hook 已立即建分支时，子会话首轮直接续接、不重复建分支', async () => {
    const shim = makeShim()
    try {
      const eagerBranch = '38457812034871042'
      shim.branches().rememberTurn('parent-session', PARENT_CONV, 2, { replyMessageId: SOURCE_MSG })
      shim.branches().noteFork('child-session', 'parent-session', {
        sourceConversationId: PARENT_CONV,
        sourceMessageId: SOURCE_MSG,
        inheritedMessages: 2,
        branchConversationId: eagerBranch,
      })

      const base = await shim.baseUrl()
      const res = await realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${shim.token()}`,
          'session_id': 'child-session',
        },
        body: JSON.stringify({
          model: '0',
          stream: true,
          messages: [
            { role: 'user', content: '起始问题' },
            { role: 'assistant', content: '父会话的回答' },
            { role: 'user', content: '分支的新问题' },
          ],
        }),
      })
      await res.text()

      // hook 已经建过分支：首轮不应再发 create 请求。
      expect(creates.length).toBe(0)
      // 但必须续接那个已建好的分支 conversation。
      expect(chats.length).toBeGreaterThan(0)
      expect(chats[0]!.body.client_meta.conversation_id).toBe(eagerBranch)
      expect(chats[0]!.body.option.need_create_conversation).toBe(false)
      expect(shim.branches().pendingCount).toBe(0)
    } finally {
      await shim.close().catch(() => {})
    }
  })

  it('没有 fork 记录的会话不会创建分支，走普通新会话', async () => {
    const shim = makeShim()
    try {
      const base = await shim.baseUrl()
      const res = await realFetch(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${shim.token()}`,
          'session_id': 'unrelated-session',
        },
        body: JSON.stringify({
          model: '0',
          stream: true,
          messages: [{ role: 'user', content: '普通问题' }],
        }),
      })
      await res.text()

      expect(creates.length).toBe(0)
      expect(chats.length).toBeGreaterThan(0)
    } finally {
      await shim.close().catch(() => {})
    }
  })
})

describe('分支协议纯函数（对照抓包）', () => {
  it('buildBranchCreateBody 产出 cmd 1100 + fork_type 0 的抓包形状', () => {
    const body = buildBranchCreateBody({
      sourceConversationId: PARENT_CONV,
      sourceMessageId: SOURCE_MSG,
      modelItemKey: 'person-deepseek-v4-1-flash-261017',
      modeId: '3',
      botId: '7338286299411103781',
    }) as any
    expect(body.cmd).toBe(1100)
    const u = body.uplink_body.create_conv_uplink_body
    expect(u.fork_type).toBe(0)
    expect(u.source_conversation_id).toBe(PARENT_CONV)
    expect(u.source_message_id).toBe(SOURCE_MSG)
    expect(u.ext.model_item_key).toBe('person-deepseek-v4-1-flash-261017')
    expect(u.ext.reply_mode).toBe('3')
  })

  it('selectBranchSource 选到继承前缀内最后一条已记录回复', () => {
    const turns = [
      { threadMessages: 2, replyMessageId: 'msg-2', at: 1 },
      { threadMessages: 4, replyMessageId: 'msg-4', at: 2 },
    ]
    expect(selectBranchSource(turns, 2)?.replyMessageId).toBe('msg-2')
    expect(selectBranchSource(turns, 3)?.replyMessageId).toBe('msg-2')
    expect(selectBranchSource(turns, 4)?.replyMessageId).toBe('msg-4')
  })

  it('planBranchTurn 只发送分支缺少的增量', () => {
    const fork = {
      parentSessionId: 'p', sourceConversationId: PARENT_CONV,
      sourceMessageId: SOURCE_MSG, inheritedMessages: 2, at: 1,
    }
    const msgs = [
      { role: 'user', content: 'a' },
      { role: 'assistant', content: 'b' },
      { role: 'user', content: 'c' },
    ]
    const plan = planBranchTurn(fork, msgs)
    expect(plan?.from).toBe(2)
    expect(plan?.delta).toEqual([{ role: 'user', content: 'c' }])
  })

  it('branchGate 只对本插件 provider 放行', () => {
    expect(branchGate('doubao')).toBe(true)
    expect(branchGate('deepseek')).toBe(false)
    expect(branchGate(undefined)).toBe(false)
  })
})
