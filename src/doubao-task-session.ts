/**
 * Cross-request state for one in-flight 「工作任务」.
 *
 * WHY THIS HAS TO EXIST. A task turn is not one request/response pair. The
 * server runs its own agent loop and dispatches work down a SEPARATE channel
 * (`alice/office/tool_local/*`) while the chat stream merely carries text. The
 * two are independent: measured 2026-11-26, cancelling the chat stream the
 * instant it opens does NOT stop `cmd_call` / `tool_call` dispatch, and results
 * can be posted entirely out of band.
 *
 * That independence is what makes DSH-executed tools possible. The turn becomes:
 *
 *   request 1  open task ─┐ cancel stream, poll ack
 *                          └─ tool_call #1  → return `tool_calls` to DSH, STOP
 *   (DSH executes the tool under its own permissions and audit trail)
 *   request 2  carries a `role: "tool"` result
 *              └─ post it out of band → poll → tool_call #2 → return, STOP
 *   …
 *   request N  poll → `agent_finished` → resume the stream at `start_seq`
 *              └─ stream the final answer up, clear the entry
 *
 * Nothing here executes a tool. The plugin never touches the filesystem on a
 * task's behalf; DSH does, exactly as it does for every other provider.
 *
 * WHAT IS KEYED, AND WHY BY SESSION. The Harness resends the whole transcript on
 * every turn, so a stable per-conversation handle is derived from its opening
 * message (`sessionKeyOf`). Two chats that happen to open identically are still
 * separate DSH sessions, and the entry is cleared the moment a task finishes, so
 * a stale map cannot leak into an unrelated turn.
 *
 * @module dsh-connect-doubao/task-session
 */

/** One task turn suspended between DSH requests. */
export interface PendingTask {
  /** Client-generated `unique_key`; the server's handle on this turn. */
  uniqueKey: string
  /** `conversation_id` the server issued when it accepted the turn. */
  conversationId: string
  /** Next `seq` to poll on `msg/ack`. */
  nextSeq: number
  /** `sandbox_id` the runtime declared; required on every tool result. */
  sandboxId: string
  /** The tool currently handed to DSH, or `''` when nothing is outstanding. */
  toolCallId: string
  /** Its name, kept for the result envelope and for diagnostics. */
  toolName: string
  /**
   * The `seq` the tool was dispatched on.
   *
   * The result must be posted against EXACTLY this message id. `nextSeq` (the
   * poll cursor for the next leg) is a different number, and posting with it
   * answered `710010702` — the server had no such message — so the task stalled
   * and the same tool was re-dispatched forever.
   */
  toolSeq: number
  /**
   * Last SSE event id seen on the chat stream, and the answer text so far.
   *
   * The stream is NOT closed when a tool is handed over — the final answer is
   * written into it, and closing it discarded the answer (DSH then reported
   * `returned a completed response with no content`). Instead the live reader is
   * parked here and the next leg continues reading the SAME stream.
   */
  streamLastId: number
  /**
   * The assistant reply id (`chat_id`) of the turn this task is running.
   *
   * `break_stream_msg` needs it to interrupt the SERVER. Kept here so it
   * survives the request boundary: each leg calls `streamCompletion`
   * afresh, so a local variable in that function is lost exactly when a
   * cancellation arrives (observed 2026-12-02: break never fired because
   * the leg holding it had already returned).
   */
  replyMessageId: string
  /** Account id that started this turn, so cancel/orphan breaks use the same cookies. */
  accountId?: string | undefined
  /** Answer text accumulated from the parked stream. */
  streamText: string
  /** Cumulative stream text already emitted to the host; next leg sends only what's new. */
  emittedTextLen: number
  /**
   * The SHARED accumulator for the one upstream stream this task owns.
   *
   * Not a copy: every leg reads and appends to this same object, so text gathered
   * before a tool handoff is still there when the next leg collects the answer.
   */
  streamState?: TaskStreamState | undefined
  /**
   * The live SSE reader, or `undefined` once it has ended.
   *
   * Deliberately `unknown`-typed at this boundary: the store has no business
   * knowing about web streams, and a reader from an earlier request must never
   * be "revived" if the runtime already tore it down.
   */
  stream: unknown
  /**
   * Resume a parked stream rather than opening a new turn.
   *
   * True once a task has handed a tool to DSH and is waiting for the result; the
   * next leg posts that result and keeps DRAINING `stream` instead of creating
   * another turn (which is what produced duplicate tool dispatch).
   */
  awaitingToolResult: boolean
  /**
   * Asked-for workspace, so a resumed turn keeps confining bookkeeping to the
   * same root the original request declared.
   */
  workspace: string
  /** Epoch ms of the last activity, for the TTL sweep. */
  at: number
}

/**
 * Live state of one upstream SSE stream, shared across task legs.
 *
 * WHY A SHARED OBJECT. A task spans several HTTP requests, but only ONE upstream
 * stream exists, and only one pump may read it: `ReadableStreamDefaultReader`
 * hands out each byte exactly once. Giving every leg its own accumulator meant
 * the text landed in whichever leg's pump happened to win the race — observed as
 * `textLen=36` in one pump and `textLen=0` in the leg that actually returned.
 *
 * So the accumulator and the "who is reading" flag live here, and each leg
 * reads/writes the SAME instance.
 */
export interface TaskStreamState {
  /** Answer text collected so far, across all legs. */
  text: string
  /** Set once the upstream stream has ended (or the reader was released). */
  ended: boolean
  /** A `STREAM_ERROR` message, if the turn carried one. */
  error: string
  /**
   * The assistant reply id (`chat_id`) seen on this stream.
   *
   * Captured HERE rather than from the turn result because a task leg
   * returns as soon as it dispatches a tool, before the reply id has been
   * parsed — and that is exactly the moment a cancellation arrives.
   */
  replyMessageId?: string
}

/**
 * A task nobody has touched for this long is abandoned.
 */
export const PENDING_TASK_TTL_MS = 60 * 60 * 1000
/** Hard cap so a long-lived host cannot grow the map without bound. */
export const PENDING_TASK_MAX = 64

/**
 * Bounded, TTL'd store of suspended task turns.
 *
 * A plain Map with an explicit sweep is enough: entries are few (one per chat
 * with a task in flight), and every miss is a cheap restart rather than a
 * correctness problem — a task whose entry was lost simply starts over, which is
 * what this plugin did before the loop existed.
 */
export class PendingTaskStore {
  private readonly entries = new Map<string, PendingTask>()

  constructor(
    private readonly ttlMs: number = PENDING_TASK_TTL_MS,
    private readonly maxEntries: number = PENDING_TASK_MAX,
  ) {}

  get(key: string | undefined, now = Date.now()): PendingTask | undefined {
    if (key === undefined) return undefined
    const entry = this.entries.get(key)
    if (entry === undefined) return undefined
    if (now - entry.at > this.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  set(key: string | undefined, task: PendingTask, now = Date.now()): void {
    if (key === undefined) return
    // Re-insert so insertion order tracks recency: Map keeps an existing key's
    // original position, which would evict a live task while stale ones sit in
    // front of it.
    this.entries.delete(key)
    this.entries.set(key, { ...task, at: now })
    if (this.entries.size <= this.maxEntries) return
    for (const oldest of this.entries.keys()) {
      this.entries.delete(oldest)
      if (this.entries.size <= this.maxEntries) break
    }
  }

  clear(key: string | undefined): void {
    if (key !== undefined) this.entries.delete(key)
  }

  get size(): number {
    return this.entries.size
  }

  /** Test/诊断 hook: drop everything. */
  reset(): void {
    this.entries.clear()
  }
}

/**
 * Process-wide store.
 *
 * One instance per host process, because the task survives many HTTP requests
 * into the same shim. A restart simply drops in-flight tasks, which the user
 * sees as "the task stopped" — the same outcome as closing the client would
 * produce.
 */
export const pendingTasks = new PendingTaskStore()