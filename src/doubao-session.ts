/**
 * Conversation continuity.
 *
 * WHY. Until now every turn re-flattened the whole transcript into one prompt and
 * sent it as a brand-new conversation. That is stateless and honest, but it
 * degrades long chats: role prefixes blur into prose, and the server's own
 * context handling (memory, attachments, per-conversation state) never applies.
 *
 * Doubao expects the opposite: the client sends ONE new message plus the
 * `conversation_id` it got back on the previous turn. This module decides when a
 * request is a continuation of the previous one and what delta to send.
 *
 * HOW A SESSION IS RECOGNISED. The Harness is stateless — it hands over the full
 * transcript every time — so continuity has to be inferred. The rule: two
 * requests belong to one conversation when the FIRST message is identical and
 * the transcript has GROWN. That is exactly the shape of "the same chat, one
 * more turn". A fresh conversation reuses the same opening only if the user
 * literally starts a new chat with the same first message, in which case the
 * server-side conversation is a harmless extra (and is dropped on TTL).
 *
 * This is a heuristic, so it is deliberately conservative: any doubt (different
 * opening, same length, shorter transcript) starts a NEW conversation, which is
 * the behaviour this plugin had before and is never worse than a wrong reuse.
 *
 * @module dsh-connect-doubao/session
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Minimal inbound message shape. */
export interface InboundMessage {
  role?: string
  content?: unknown
}

/** What we remember about one Doubao conversation. */
export interface SessionState {
  /** `conversation_id` the server assigned on the last turn. */
  conversationId: string
  /** How many inbound messages that turn had. */
  messageCount: number
  /** Epoch ms of the last use, for TTL. */
  at: number
}

/**
 * A conversation nobody has touched for this long is dropped.
 *
 * Deliberately long: Doubao threads on the account live for weeks, and every
 * dropped id makes the next turn open a NEW conversation — re-uploading the
 * whole transcript instead of sending the delta, which is exactly what costs
 * quota. A stale id is safe to keep because a continuation the server rejects
 * (710020202) is re-issued as a fresh conversation within the same turn (see
 * the shim), so expiry only needs to bound staleness, not to prevent loops.
 */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** Hard cap, so a long-lived host cannot grow this map without bound. */
export const SESSION_MAX_ENTRIES = 256

/**
 * Stable key for a transcript's opening HUMAN turn.
 *
 * Keyed on the first `user` message rather than `messages[0]`: the Harness
 * usually opens with a system prompt that is IDENTICAL across unrelated chats,
 * so keying on it would collapse every conversation into one entry — and the
 * next turn would be appended to a stranger's thread.
 *
 * INJECTED CONTEXT MUST BE SKIPPED. The Harness re-sends its own machine context
 * as `user` messages — `runtime-context`, `time-context`, `skill-catalog`,
 * `runtime-context` and friends — and `time-context` CHANGES ON EVERY TURN. Taking
 * the first `user` message verbatim therefore produced a DIFFERENT key each turn,
 * so a suspended 「工作任务」 could never be found again on the following request:
 * the task restarted from scratch while the previous one stayed alive upstream,
 * which is exactly the 「本机连接断开」/「处理失败」 pair the user saw — DSH failed
 * with `no content` while Doubao kept waiting for a result nobody posted.
 *
 * A message is skipped when it looks like injected context: it carries one of the
 * known markers, or it is an XML-ish `<tag>` wrapper the Harness uses.
 *
 * Hashed rather than stored: the key outlives a single request, and user text
 * has no business being held there.
 */
export const INJECTED_CONTEXT_MARKERS = [
  'Current runtime context',
  'Current working directory:',
  'Time sampled while preparing',
  'Elapsed since the preceding',
  'Available skills:',
  '[Plugin context from',
  '[the previous turn was interrupted',
  '<system-reminder>',
  '<available_skills>',
  '<mcp_catalog>',
  '<hindsight_pages>',
  '<hindsight_page_refresh>',
  '<hindsight_knowledge',
  'A skill is a reusable set of task-specific instructions',
  'The following MCP servers are available',
  'You are an AI agent powered by',
] as const

/**
 * True when a `user` message is Harness-injected context rather than a human
 * turn: empty, an XML-ish wrapper, or carrying a known framework marker.
 *
 * Shared by `sessionKeyOf` and the shim's fresh-turn detection, which must
 * look at the last message that is NOT injected context — the Harness appends
 * these blocks to EVERY request, including tool-result continuations.
 */
export function isInjectedUserMessage(message: { role?: unknown; content?: unknown } | undefined | null): boolean {
  if (message === undefined || message === null) return false
  if (message.role !== 'user') return false
  const text = typeof message.content === 'string' ? message.content : JSON.stringify(message?.content ?? '')
  const trimmed = text.trimStart()
  if (trimmed === '') return true
  if (/^<[a-z][a-z0-9_-]*>/i.test(trimmed)) return true
  return INJECTED_CONTEXT_MARKERS.some((marker) => text.includes(marker))
}

/**
 * The DSH session's REAL working directory, read out of the inbound transcript.
 *
 * WHY THIS EXISTS. The 「工作任务」 envelope must declare a workspace the server
 * can plan against, and the plugin used to declare `process.cwd()` — the DSH
 * HOST's start-up directory. Under the Desktop shell that is the PROFILE
 * directory (`~/.dsh/profiles/desktop`), because the Electron main process
 * spawns the Host with `cwd: this.projectDir`. So Doubao was told the
 * workspace was the profile folder, and it answered "your workspace is
 * ~/.dsh/profiles/desktop" while the session's actual cwd was something else
 * entirely.
 *
 * The real cwd is in the transcript: the Harness contributes the working
 * directory as USER CONTEXT, prefixed with `Current working directory:`
 * (the same marker {@link INJECTED_CONTEXT_MARKERS} already lists). Extracting
 * it needs no host change.
 *
 * Returns `undefined` when the transcript carries no such line — the caller
 * then keeps its previous fallback rather than inventing a path.
 */
export function sessionCwdOf(messages: readonly InboundMessage[] | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message?.content ?? '')
    if (!text.includes('Current working directory:')) continue
    const match = /Current working directory:\s*(.+)/.exec(text)
    const value = match?.[1]?.trim()
    if (value === undefined || value === '') continue
    // The line may end the block or be followed by more context; take the path
    // token only. A Windows path can contain spaces, so stop at the first
    // newline rather than at the first space.
    const path = value.split(/\r?\n/, 1)[0]?.trim() ?? ''
    if (path === '') continue
    /**
     * THE HARNESS RENDERS THIS AS `Current working directory: <JSON-quoted path>.`
     *
     * The working-directory service builds the line with
     * `JSON.stringify(path)` and appends a period, so the real text is
     * `Current working directory: "D:\\Code\\Project\\未知\\dsh-plugins".`
     *
     * Both the quotes and the trailing period are PRESENTATION, not part of the
     * path. Keeping either would make the declared workspace a directory that
     * does not exist — and Doubao would then plan against a path nothing lives
     * under.
     *
     * The path is unescaped the way `JSON.stringify` escapes it, so the
     * backslashes survive a JSON round-trip unchanged.
     */
    const quoted = path.match(/^"(.*)"\.?$/s)
    if (quoted !== null) {
      const unquoted = quoted[1] ?? ''
      if (unquoted === '') continue
      return unquoted
    }
    // An UNQUOTED path (a hand-written context, an older host, or a POSIX
    // render) still carries the sentence's trailing period.
    const bare = path.replace(/\.$/, '').trim()
    return bare === '' ? undefined : bare
  }
  return undefined
}

export function sessionKeyOf(messages: readonly InboundMessage[] | undefined): string | undefined {
  if (!Array.isArray(messages) || messages.length === 0) return undefined
  const textOf = (message: InboundMessage): string =>
    typeof message?.content === 'string' ? message.content : JSON.stringify(message?.content ?? '')
  const users = messages.filter((message) => message?.role === 'user')
  const opening = users.find((message) => !isInjectedUserMessage(message))
    ?? users[0]
    ?? messages[0]
  if (opening === undefined) return undefined
  const text = textOf(opening)
  if (!text) return undefined
  return createHash('sha256').update(`${opening?.role ?? 'user'}\u0000${text}`).digest('hex').slice(0, 32)
}

/**
 * Whether this request continues the remembered conversation.
 *
 * Requires a stored conversation id AND a strictly longer transcript. Equal
 * length is a RE-RUN of the same turn (a retry, or a regeneration), which must
 * not be appended to the server-side conversation as if it were new.
 */
export function isContinuation(
  messages: readonly InboundMessage[] | undefined,
  state: SessionState | undefined,
): state is SessionState {
  if (state === undefined) return false
  if (!Array.isArray(messages)) return false
  return messages.length > state.messageCount
}

/**
 * The messages a continuation must actually send.
 *
 * Everything before `messageCount` is already on the server. Slicing from the
 * INTENDED index to the end also covers the case where the Harness resent an
 * extra prior message.
 */
export function continuationDelta(
  messages: readonly InboundMessage[],
  state: SessionState,
): InboundMessage[] {
  const from = Math.min(Math.max(state.messageCount, 0), messages.length)
  return messages.slice(from)
}

/** Bounded, TTL'd store of conversation ids, optionally persisted to disk. */
export class ConversationStore {
  private readonly entries = new Map<string, SessionState>()

  constructor(
    private readonly ttlMs: number = SESSION_TTL_MS,
    private readonly maxEntries: number = SESSION_MAX_ENTRIES,
    /**
     * When set, entries also live on disk so a host RESTART can still find the
     * conversation it was talking to.
     *
     * Without persistence, every restart wipes the map: the next turn in a
     * long-lived session starts a brand-new conversation upstream even though
     * the transcript (and the session key) say it is the same chat — the
     * observed "重启后开了个新会话，而不是找到并复用目标会话".
     */
    private readonly storagePath: string | undefined = undefined,
  ) {
    this.loadFromDisk()
  }

  /**
   * Restore entries from disk at construction.
   *
   * Entries older than the TTL are dropped rather than trusted: a week-old
   * conversation id is as dead upstream as an expired one, and reusing it would
   * only burn one rejected continuation round.
   */
  private loadFromDisk(): void {
    if (this.storagePath === undefined) return
    try {
      const text = readFileSync(this.storagePath, 'utf8')
      const parsed = JSON.parse(text) as { sessions?: unknown }
      const list = Array.isArray(parsed.sessions) ? parsed.sessions : []
      for (const entry of list) {
        if (entry === null || typeof entry !== 'object') continue
        const record = entry as { key?: unknown; conversationId?: unknown; messageCount?: unknown; at?: unknown }
        if (typeof record.key !== 'string' || typeof record.conversationId !== 'string') continue
        if (typeof record.messageCount !== 'number' || typeof record.at !== 'number') continue
        if (Date.now() - record.at > this.ttlMs) continue
        this.entries.set(record.key, {
          conversationId: record.conversationId,
          messageCount: record.messageCount,
          at: record.at,
        })
      }
    } catch {
      // Missing or corrupt file: start empty rather than fail to register.
    }
  }

  /** Persist the whole map. Best-effort: a storage failure must not break a turn. */
  private persistToDisk(): void {
    if (this.storagePath === undefined) return
    try {
      const sessions = Array.from(this.entries.entries()).map(([key, state]) => ({
        key,
        conversationId: state.conversationId,
        messageCount: state.messageCount,
        at: state.at,
      }))
      mkdirSync(dirname(this.storagePath), { recursive: true })
      const temp = `${this.storagePath}.${process.pid}.tmp`
      writeFileSync(temp, `${JSON.stringify({ version: 1, savedAt: Date.now(), sessions })}\n`, 'utf8')
      renameSync(temp, this.storagePath)
    } catch {
      // Keep serving; the in-memory map remains the source of truth for this
      // process. The disk copy only needs to survive a restart.
    }
  }

  get(key: string | undefined, now = Date.now()): SessionState | undefined {
    if (key === undefined) return undefined
    const state = this.entries.get(key)
    if (state === undefined) return undefined
    if (now - state.at > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return state
  }

  remember(key: string | undefined, conversationId: string, messageCount: number, now = Date.now()): void {
    if (key === undefined || conversationId === '') return
    // Re-insert instead of set: Map keeps an existing key's ORIGINAL position,
    // which would make the eviction order insertion-based rather than least-
    // recently-used — evicting a live session while stale ones sit at the end.
    this.entries.delete(key)
    this.entries.set(key, { conversationId, messageCount, at: now })
    if (this.entries.size <= this.maxEntries) {
      this.persistToDisk()
      return
    }
    // Oldest-first eviction: Map preserves insertion order, and `remember`
    // re-inserts on every turn, so the front is the least recently written.
    for (const oldest of this.entries.keys()) {
      this.entries.delete(oldest)
      if (this.entries.size <= this.maxEntries) break
    }
    this.persistToDisk()
  }

  forget(key: string | undefined): void {
    if (key !== undefined) this.entries.delete(key)
    this.persistToDisk()
  }

  get size(): number {
    return this.entries.size
  }
}
