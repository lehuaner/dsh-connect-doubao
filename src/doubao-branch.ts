/**
 * Doubao conversation branches (「分支」).
 *
 * WHY. The Harness can FORK a session: the child starts with a byte-identical
 * copy of the parent's prefix and then diverges. From this plugin's point of
 * view that child looks exactly like a normal continuation — same opening
 * message, longer transcript — so the old code appended the child's first turn
 * to the PARENT's Doubao thread. Two DSH sessions then shared one upstream
 * conversation: the branch's message appeared in the parent chat, and the
 * parent's later turns appeared in the branch.
 *
 * WHAT THE CLIENT DOES. A branch is its own SERVER-SIDE object. The desktop
 * client creates it with `POST /im/conversation/create` (cmd 1100) and a
 * `create_conv_uplink_body` that names the source thread and the exact message
 * to fork at:
 *
 *   source_conversation_id  the conversation being branched
 *   source_message_id       the LAST message the branch inherits
 *   fork_type               0 — fork after a message (the only observed value)
 *
 * The server answers with a NEW conversation whose `extra` records
 * `fork_from_conversation_id` / `source_message_id` / `fork_seq`, and whose
 * history already contains everything up to that message. The next turn is then
 * an ordinary continuation of the new id.
 *
 * WHEN IT IS ENABLED — the user's rule, and the only safe one:
 *
 *   「如果上个会话是豆包插件发出，那么启用」
 *
 * A branch is created only when this plugin still knows the parent's Doubao
 * conversation id (`BranchStore.threadOf`) — which by construction means the
 * parent ran on this plugin (「上个会话是豆包插件发出」). A session that ran on
 * another provider has no Doubao thread to branch from; inventing one would
 * fork a conversation the user never had.
 *
 * HOOK POINT. The client's 「分支」 calls `sessionController.fork(request)`
 * (a Remote method), NOT `sessions.fork()`. Its implementation builds a fork
 * seed and calls `ctx.agents.create(...)` directly, so patching `sessions.fork`
 * never sees a user fork — an earlier version of this feature did exactly that
 * and silently did nothing. The real entry point is hooked in `index.ts`.
 *
 * @module dsh-connect-doubao/branch
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { InboundMessage } from './doubao-session.ts'

/** `fork_type` the client sends: fork AFTER `source_message_id`. */
export const BRANCH_FORK_TYPE = 0

/** `conversation_type` for a bot conversation; the chat endpoint uses the same 3. */
const BRANCH_CONVERSATION_TYPE = 3

/** `conversation_scene: 5` in the captured branch request (bot chat surface). */
const BRANCH_CONVERSATION_SCENE = 5

/** `bot_type: 3` in the captured branch request. */
const BRANCH_BOT_TYPE = 3

/**
 * `ext.agent_task_param` the captured branch request carries.
 *
 * This is the CONVERSATION-INIT placeholder (empty identity, `runtime_type: 1`),
 * not the real task parameter — the turn that follows carries the live one.
 * Copied verbatim so the created conversation is shaped like the client's.
 */
const BRANCH_AGENT_TASK_PARAM = JSON.stringify({
  runtime_type: 1,
  device_name: '',
  local_app_id: '',
  local_device_id: '',
  folder_name: '',
  workspace: '',
})

/** Inputs of one branch-creation request. */
export interface BranchCreateInput {
  /** Conversation the branch is copied from. */
  sourceConversationId: string
  /** Last message the branch inherits. */
  sourceMessageId: string
  /** `model_item_key` the branch continues under. */
  modelItemKey: string
  /** `mode_id` — "3" for 工作任务, "1" for ordinary chat (see `modeIdOf`). */
  modeId: string
  /** The assistant the conversation belongs to. */
  botId: string
}

/**
 * The exact `create_conv_uplink_body` envelope.
 *
 * Field-for-field from the capture `豆包分支_解析结果/031_…im_conversation_create`
 * (measured 2026-12-02): the empty `*_message_id_list` arrays, the `project_id`
 * empty string and `fork_type: 0` are all part of the shape the server accepts,
 * so they are sent rather than omitted.
 */
export function buildBranchCreateBody(input: BranchCreateInput): Record<string, unknown> {
  return {
    cmd: 1100,
    uplink_body: {
      create_conv_uplink_body: {
        conversation_type: BRANCH_CONVERSATION_TYPE,
        conversation_scene: BRANCH_CONVERSATION_SCENE,
        participant_list: [{ user_id: input.botId, user_type: 2 }],
        source_message_id: input.sourceMessageId,
        source_conversation_id: input.sourceConversationId,
        local_message_id_list: [],
        // Present-but-empty in the capture: the client forks exactly one message.
        source_message_id_list: [],
        project_id: '',
        bot_type: BRANCH_BOT_TYPE,
        fork_type: BRANCH_FORK_TYPE,
        ext: {
          /**
           * The captured task branch sends "3" here, the same value as `mode_id`.
           * Ordinary chat has no capture of its own, so the mode id is reused:
           * the two are the same axis (3 = agent task reply, 1 = plain reply).
           */
          reply_mode: input.modeId,
          mode_id: input.modeId,
          model_item_key: input.modelItemKey,
          agent_task_param: BRANCH_AGENT_TASK_PARAM,
        },
      },
    },
    sequence_id: crypto.randomUUID(),
    channel: 2,
    version: '1',
  }
}

/* ------------------------------------------------------------------ *
 * The gate
 * ------------------------------------------------------------------ */

/**
 * Whether a fork may become a Doubao branch.
 *
 * `provider` is the provider the CHILD session inherited from its parent
 * (`requestHeader().config.provider` on the forked session). Only the plugin's
 * own provider may branch: any other provider's parent has no Doubao thread,
 * which is exactly the user's rule — 「上个会话是豆包插件发出」才启用.
 */
export function branchGate(provider: string | undefined): boolean {
  return provider === 'doubao'
}

/* ------------------------------------------------------------------ *
 * Per-session bookkeeping
 * ------------------------------------------------------------------ */

/** One finished turn, as the SERVER saw it. */
export interface BranchTurn {
  /**
   * How many model messages the upstream thread contained after this turn:
   * inbound transcript + the assistant reply.
   */
  threadMessages: number
  /** `question_id` of the user message this turn submitted. */
  userMessageId?: string
  /** `chat_id` of the assistant reply this turn produced. */
  replyMessageId?: string
  at: number
}

/** What we know about one DSH session's upstream thread. */
export interface SessionThread {
  conversationId: string
  /** Bounded, oldest-first; the last entry is the thread's tail. */
  turns: BranchTurn[]
  at: number
}

/** A fork the hook saw; the Doubao branch may already be created. */
export interface PendingBranch {
  parentSessionId: string
  sourceConversationId: string
  /**
   * Last message the branch inherits. Empty means "resolve the parent thread's
   * tail at creation time" — used when no turn id was recorded for the fork
   * point (e.g. the parent ran before this feature existed).
   */
  sourceMessageId: string
  /** Model messages the branch already contains. */
  inheritedMessages: number
  /**
   * The NEW conversation id returned by `im/conversation/create` at fork time.
   * Set when the hook created the branch eagerly (so Doubao shows it the moment
   * the user clicks 「分支」). When present, the child's first turn continues
   * THIS id directly instead of creating another branch.
   */
  branchConversationId?: string
  at: number
}

/** How many turns one session keeps — enough to fork at any recent message. */
export const BRANCH_TURN_HISTORY = 32
/** Same lifetime as the conversation store; both describe upstream threads. */
export const BRANCH_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Hard cap on tracked sessions. */
export const BRANCH_MAX_SESSIONS = 512

/**
 * The turn a fork at `inheritedMessages` should point at.
 *
 * The child inherited `inheritedMessages` model messages from the parent. The
 * branch's `source_message_id` must name the last message the parent's thread
 * held at that point — i.e. the latest turn whose `threadMessages` does not
 * exceed it. `undefined` means the fork predates anything we recorded.
 */
export function selectBranchSource(
  turns: readonly BranchTurn[],
  inheritedMessages: number,
): BranchTurn | undefined {
  let found: BranchTurn | undefined
  for (const turn of turns) {
    if (turn.threadMessages <= inheritedMessages) found = turn
  }
  return found
}

/**
 * What to send on the child's FIRST turn after a branch was created.
 *
 * The branch already holds `inheritedMessages` messages, so the turn is a plain
 * continuation from that offset. Returns `undefined` when the request carries
 * nothing the branch is missing — the caller then falls back to the ordinary
 * new-conversation path rather than send an empty message.
 */
export function planBranchTurn(
  pending: PendingBranch,
  messages: readonly InboundMessage[] | undefined,
): { delta: InboundMessage[]; from: number } | undefined {
  if (!Array.isArray(messages)) return undefined
  const from = pending.inheritedMessages
  if (!Number.isInteger(from) || from < 0 || from >= messages.length) return undefined
  const delta = messages.slice(from)
  return delta.length === 0 ? undefined : { delta, from }
}

/**
 * Session-id keyed registry: `sessionId → upstream thread`, plus the forks the
 * sessions hook announced and their children have not consumed yet.
 *
 * WHY SESSION IDS AND NOT TRANSCRIPT KEYS. A fork's child has the SAME opening
 * message as its parent, so `ConversationStore`'s transcript hash cannot tell
 * them apart — by construction. The DSH session id can, and it reaches the shim
 * as the `session_id` header pi-ai sends (see `doubao-adapter.ts`).
 */
export class BranchStore {
  private readonly threads = new Map<string, SessionThread>()
  private readonly forks = new Map<string, PendingBranch>()

  constructor(
    private readonly ttlMs: number = BRANCH_TTL_MS,
    private readonly maxSessions: number = BRANCH_MAX_SESSIONS,
    /** When set, threads and pending forks survive a host restart. */
    private readonly storagePath: string | undefined = undefined,
    private readonly now: () => number = Date.now,
  ) {
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    if (this.storagePath === undefined) return
    try {
      const parsed = JSON.parse(readFileSync(this.storagePath, 'utf8')) as {
        threads?: unknown
        forks?: unknown
      }
      const now = this.now()
      for (const entry of Array.isArray(parsed.threads) ? parsed.threads : []) {
        if (entry === null || typeof entry !== 'object') continue
        const record = entry as { sessionId?: unknown; conversationId?: unknown; turns?: unknown; at?: unknown }
        if (typeof record.sessionId !== 'string' || typeof record.conversationId !== 'string') continue
        if (typeof record.at !== 'number' || now - record.at > this.ttlMs) continue
        const turns: BranchTurn[] = []
        for (const raw of Array.isArray(record.turns) ? record.turns : []) {
          if (raw === null || typeof raw !== 'object') continue
          const turn = raw as { threadMessages?: unknown; userMessageId?: unknown; replyMessageId?: unknown; at?: unknown }
          if (typeof turn.threadMessages !== 'number') continue
          turns.push({
            threadMessages: turn.threadMessages,
            ...(typeof turn.userMessageId === 'string' ? { userMessageId: turn.userMessageId } : {}),
            ...(typeof turn.replyMessageId === 'string' ? { replyMessageId: turn.replyMessageId } : {}),
            at: typeof turn.at === 'number' ? turn.at : record.at,
          })
        }
        this.threads.set(record.sessionId, { conversationId: record.conversationId, turns, at: record.at })
      }
      for (const entry of Array.isArray(parsed.forks) ? parsed.forks : []) {
        if (entry === null || typeof entry !== 'object') continue
        const record = entry as {
          childSessionId?: unknown
          parentSessionId?: unknown
          sourceConversationId?: unknown
          sourceMessageId?: unknown
          inheritedMessages?: unknown
          at?: unknown
        }
        if (typeof record.childSessionId !== 'string') continue
        if (typeof record.parentSessionId !== 'string' || typeof record.sourceConversationId !== 'string') continue
        if (typeof record.inheritedMessages !== 'number' || typeof record.at !== 'number') continue
        if (now - record.at > this.ttlMs) continue
        const rec = record as typeof record & { branchConversationId?: unknown }
        this.forks.set(record.childSessionId, {
          parentSessionId: record.parentSessionId,
          sourceConversationId: record.sourceConversationId,
          sourceMessageId: typeof record.sourceMessageId === 'string' ? record.sourceMessageId : '',
          inheritedMessages: record.inheritedMessages,
          ...(typeof rec.branchConversationId === 'string' && rec.branchConversationId !== ''
            ? { branchConversationId: rec.branchConversationId }
            : {}),
          at: record.at,
        })
      }
    } catch {
      // Missing or corrupt file: start empty. A lost fork is a missed branch,
      // never a wrong one.
    }
  }

  private persist(): void {
    if (this.storagePath === undefined) return
    try {
      const threads = Array.from(this.threads.entries()).map(([sessionId, thread]) => ({
        sessionId,
        conversationId: thread.conversationId,
        turns: thread.turns,
        at: thread.at,
      }))
      const forks = Array.from(this.forks.entries()).map(([childSessionId, fork]) => ({
        childSessionId,
        ...fork,
      }))
      mkdirSync(dirname(this.storagePath), { recursive: true })
      const temp = `${this.storagePath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify({ version: 1, savedAt: this.now(), threads, forks })}\n`, 'utf8')
      renameSync(temp, this.storagePath)
    } catch {
      // Best-effort: the in-memory registry stays authoritative for this process.
    }
  }

  /** Record one finished turn against the DSH session that produced it. */
  rememberTurn(
    sessionId: string | undefined,
    conversationId: string,
    threadMessages: number,
    ids: { userMessageId?: string | undefined; replyMessageId?: string | undefined } = {},
  ): void {
    if (sessionId === undefined || sessionId === '' || conversationId === '') return
    const at = this.now()
    const previous = this.threads.get(sessionId)
    const turns = previous?.turns ?? []
    // Re-insert instead of set: Map keeps an existing key's ORIGINAL position,
    // which would make eviction insertion-based rather than least-recent.
    this.threads.delete(sessionId)
    turns.push({
      threadMessages,
      ...(ids.userMessageId !== undefined && ids.userMessageId !== '' ? { userMessageId: ids.userMessageId } : {}),
      ...(ids.replyMessageId !== undefined && ids.replyMessageId !== '' ? { replyMessageId: ids.replyMessageId } : {}),
      at,
    })
    while (turns.length > BRANCH_TURN_HISTORY) turns.shift()
    this.threads.set(sessionId, { conversationId, turns, at })
    while (this.threads.size > this.maxSessions) {
      const oldest = this.threads.keys().next().value
      if (oldest === undefined) break
      this.threads.delete(oldest)
    }
    this.persist()
  }

  /** The thread a DSH session is talking to, if this plugin opened it. */
  threadOf(sessionId: string | undefined): SessionThread | undefined {
    if (sessionId === undefined) return undefined
    const thread = this.threads.get(sessionId)
    if (thread === undefined) return undefined
    if (this.now() - thread.at > this.ttlMs) {
      this.threads.delete(sessionId)
      return undefined
    }
    return thread
  }

  /**
   * Announce a fork; the child's first turn consumes it.
   *
   * `branchConversationId`, when set, is the NEW conversation the hook already
   * created at fork time — the child continues it directly without a second
   * `im/conversation/create`.
   */
  noteFork(
    childSessionId: string,
    parentSessionId: string,
    source: {
      sourceConversationId: string
      sourceMessageId: string
      inheritedMessages: number
      branchConversationId?: string
    },
  ): void {
    if (childSessionId === '' || source.sourceConversationId === '') return
    this.forks.set(childSessionId, {
      parentSessionId,
      sourceConversationId: source.sourceConversationId,
      sourceMessageId: source.sourceMessageId,
      inheritedMessages: source.inheritedMessages,
      ...(source.branchConversationId !== undefined && source.branchConversationId !== ''
        ? { branchConversationId: source.branchConversationId }
        : {}),
      at: this.now(),
    })
    this.persist()
  }

  /**
   * Whether this session is a fork child awaiting its first turn — used to force
   * the Node path instead of browser relay, which cannot continue a server-side
   * conversation (it navigates to a fresh chat page each turn).
   */
  isPendingFork(sessionId: string | undefined): boolean {
    return sessionId !== undefined && this.forks.has(sessionId)
  }

  pendingOf(childSessionId: string | undefined): PendingBranch | undefined {
    if (childSessionId === undefined) return undefined
    const fork = this.forks.get(childSessionId)
    if (fork === undefined) return undefined
    if (this.now() - fork.at > this.ttlMs) {
      this.forks.delete(childSessionId)
      return undefined
    }
    return fork
  }

  /**
   * Whether a child's first turn may branch.
   *
   * Both the gate (parent was this plugin's) and a recorded parent thread are
   * required. The pending entry is NOT removed here — a failed create must
   * leave it available for the next attempt.
   */
  branchableFor(childSessionId: string | undefined): { fork: PendingBranch; parent: SessionThread } | undefined {
    const fork = this.pendingOf(childSessionId)
    if (fork === undefined) return undefined
    const parent = this.threadOf(fork.parentSessionId)
    if (parent === undefined) return undefined
    return { fork, parent }
  }

  /**
   * The fork-hook logic, shared by `index.ts` and its test.
   *
   * Called AFTER `sessionController.fork(request)` resolved, with the parent
   * id from `request.sessionId` and the `{ sessionId }` it returned. Snapshot
   * the parent thread BEFORE the fork via {@link threadOf} and pass it in:
   * a non-existent thread means the parent was not a Doubao session, so no
   * branch is armed.
   *
   * Returns the pending fork that was armed, or `undefined` when nothing
   * qualified. Keeping this a pure method (no host calls) is what makes the
   * hook testable — the earlier bug was precisely untested hook logic.
   */
  observeForkResult(
    parentId: string | undefined,
    parentThread: SessionThread | undefined,
    result: unknown,
    branchConversationId?: string,
  ): { childId: string; fork: PendingBranch } | undefined {
    const childId = (result as { sessionId?: string } | undefined)?.sessionId
    if (parentId === undefined || parentThread === undefined || typeof childId !== 'string') return undefined
    // A fork inherits the parent's latest completed-turn prefix. `atSeq` is an
    // event index, not a message count; the last recorded thread size is our
    // message offset.
    const last = parentThread.turns[parentThread.turns.length - 1]
    const inherited = last?.threadMessages ?? 0
    if (inherited <= 0) return undefined
    const turn = selectBranchSource(parentThread.turns, inherited)
    const fork: PendingBranch = {
      parentSessionId: parentId,
      sourceConversationId: parentThread.conversationId,
      // Empty = resolve the thread tail at creation time.
      sourceMessageId: turn?.replyMessageId ?? '',
      inheritedMessages: inherited,
      ...(branchConversationId !== undefined && branchConversationId !== ''
        ? { branchConversationId }
        : {}),
      at: this.now(),
    }
    this.forks.set(childId, fork)
    this.persist()
    return { childId, fork }
  }

  /** Drop a pending fork after it was consumed (created, or found unusable). */
  consumeFork(childSessionId: string | undefined): void {
    if (childSessionId === undefined) return
    if (this.forks.delete(childSessionId)) this.persist()
  }

  get size(): number {
    return this.threads.size
  }

  get pendingCount(): number {
    return this.forks.size
  }
}
