import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
/**
 * Loopback shim for the Doubao route.
 *
 * pi-ai's OpenAI-completions API object wants an OpenAI-shaped HTTP endpoint.
 * Doubao speaks a private three-line streaming dialect at a different origin,
 * with credentials resolved out of a Chromium profile rather than a bearer
 * token. This shim is the boundary: it terminates an OpenAI-shaped request on
 * an ephemeral 127.0.0.1 port and speaks Doubao upstream.
 *
 * SECURITY. Everything in the inbound half is upstream-independent hardening
 * and is kept deliberately identical to `dsh-connect-workbuddy`'s shim:
 *
 *   * binds 127.0.0.1 only, on an ephemeral port;
 *   * Host header must name loopback (drops DNS-rebinding pages);
 *   * a browser-sent Origin must be loopback;
 *   * a per-process shared secret, compared in constant time, which pi-ai
 *     sends as `Authorization: Bearer`. The secret NEVER leaves this process
 *     and is never forwarded upstream — Doubao authenticates on the cookie
 *     jar, which the shim resolves per request;
 *   * chat POSTs must be `application/json`;
 *   * request bodies are size-capped.
 *
 * Nothing that leaves this process carries the shared secret except the
 * loopback hop, and nothing that arrives is trusted without passing all of the
 * above.
 *
 * 参考：corrinehu/dsh-workbuddy-connect（MIT，Copyright (c) 2026 Corrine Hu）；
 *   入站加固层的做法（loopback 绑定、Host/Origin 校验、常量时间 bearer 比对、
 *   JSON content-type 强制、body 上限）由该项目确立，本文件原样复用其安全策略。
 *
 * @module dsh-connect-doubao/shim
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  ConversationStore,
  INJECTED_CONTEXT_MARKERS,
  continuationDelta,
  isContinuation,
  isInjectedUserMessage,
  sessionCwdOf,
  sessionKeyOf,
} from './doubao-session.ts'
import {
  BranchStore,
  planBranchTurn,
  selectBranchSource,
  type SessionThread,
} from './doubao-branch.ts'
import {
  clearCredentialCache,
  invalidateCredentialCache,
  loadCredentialsForAccount,
  loadCredentialsForSession,
  loadDoubaoCredentials,
  lockSessionAccount,
  reloadCredentialsFor,
  sessionAccount,
  type DoubaoCredentials,
} from './doubao-auth.ts'
import { breakStreamMessage, chat, createBranchConversationDetailed, DoubaoUpstreamError, classifyDoubaoFailure, fetchConversationName, fetchConversationTail, isInvalidParamFailure, isRetryableFailure, modeIdOf, submitTaskToolResult, taskWorkspaceOf, DEFAULT_BOT_ID, type ChatRequestOptions, type DoubaoErrorKind, type DoubaoImage } from './doubao-upstream.ts'
import { pendingTasks } from './doubao-task-session.ts'
import { trace } from './doubao-trace.ts'
import { fetchQuota, findWindow, millisUntilReset } from './doubao-quota.ts'
import {
  DOUBAO_IMAGE_MODEL_ID,
  DOUBAO_MODELS,
  findDoubaoModel,
  isTaskModel,
  SKILL_CARRIER_MODEL_ID,
  type DoubaoSkillName,
} from './doubao-catalog.ts'
import { liveModels } from './doubao-discovery.ts'
import { browserRelayEnabled } from './doubao-browser-relay.ts'
import {
  buildToolContract,
  parseToolCalls,
  toolResultAsText,
  TOOL_FENCE_LANGUAGE,
  type EmulatedToolCall,
  type InboundTool,
} from './doubao-tools.ts'
import { resolveChatUsage, type TokenizableToolCall } from './doubao-tokens.ts'
import { DoubaoStatsTracker, type DoubaoStatsView } from './doubao-stats.ts'

/** Hostnames the inbound half will accept. */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** Cap on an inbound chat body. Doubao replies are short; anything larger is abuse. */
const MAX_BODY_BYTES = 4 * 1024 * 1024

/**
 * One header as a trimmed string.
 *
 * Node types a header as `string | string[] | undefined`; repeated headers are
 * joined, not picked, so a smuggled duplicate cannot silently win.
 */
function headerText(value: string | string[] | undefined): string | undefined {
  const text = Array.isArray(value) ? value.join(',') : value
  if (text === undefined) return undefined
  const trimmed = text.trim()
  return trimmed === '' ? undefined : trimmed
}


/** Streaming idle ceiling while one read is outstanding. */
export const DOUBAO_STREAM_IDLE_TIMEOUT_MS = 300_000

/** Strip a port and IPv6 brackets from a Host/Origin hostname. */
function hostnameOfHost(host: string): string {
  let hostname = host.trim()
  if (hostname.startsWith('[')) {
    const end = hostname.indexOf(']')
    return end === -1 ? hostname : hostname.slice(0, end + 1)
  }
  const colon = hostname.lastIndexOf(':')
  if (colon !== -1 && /^\d+$/.test(hostname.slice(colon + 1))) hostname = hostname.slice(0, colon)
  return hostname
}

/**
 * The Host header must name loopback. A DNS-rebinding page re-resolves an
 * attacker domain to 127.0.0.1 but still sends its own domain in Host, so this
 * drops those before any routing happens.
 */
function hostIsLoopback(host: string | undefined): boolean {
  if (host === undefined || host.trim() === '') return false
  return LOOPBACK_HOSTS.has(hostnameOfHost(host))
}

/**
 * A browser-sent Origin must be loopback. Non-browser clients send no Origin
 * at all and pass.
 */
function originIsLoopback(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim() === '') return true
  try {
    const { hostname } = new URL(origin)
    return LOOPBACK_HOSTS.has(hostname) || hostname === '::1'
  } catch {
    return false
  }
}

/** Chat-completion POSTs must carry a JSON body type (simple-request CSRF drops here). */
function isJsonContentType(req: IncomingMessage): boolean {
  const type = req.headers['content-type']
  return typeof type === 'string' && type.trim().toLowerCase().startsWith('application/json')
}

/** HTTP status each Doubao failure class surfaces as. */
const KIND_STATUS: Readonly<Record<DoubaoErrorKind, number>> = {
  // 400: the request itself is malformed (too large), not the upstream.
  context_overflow: 400,
  rate_limited: 429,
  quota_exhausted: 429,
  session_dead: 401,
  network: 502,
  upstream: 502,
  // 409, not 502: nothing is broken on the wire, and 502 would invite the host's
  // retry classifier to burn the budget on a state only a toggle can change.
  task_runtime_unavailable: 409,
  // 400: the content was refused by policy. A 5xx would tell the user "the
  // server broke" and invite a retry of text the server has already rejected.
  content_blocked: 400,
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

/** OpenAI-shaped error envelope, which is what pi-ai parses. */
function writeOpenAIError(res: ServerResponse, status: number, code: string, message: string): void {
  writeJson(res, status, { error: { message, type: code, code } })
}

export interface DoubaoShim {
  /**
   * Origin pi-ai should point its OpenAI client at.
   *
   * Awaits the listening socket. `server.listen()` is asynchronous, so a
   * caller that reads `server.address()` immediately gets `null` — which is
   * exactly what happens when the adapter builds its first model snapshot
   * during registration, moments after the shim is created. Callers must
   * await this rather than assume the port is already bound.
   */
  baseUrl(): Promise<string>
  /** Per-process shared secret, handed to pi-ai as the OpenAI apiKey. */
  token(): string
  /**
   * Origin, or `undefined` while the socket is still binding.
   *
   * pi-ai's `getModels` is synchronous, so the adapter cannot await the port.
   * This is the sync view it reads; `baseUrl()` is the awaitable one used by
   * callers that can wait (the doctor, and the adapter's own warm-up).
   */
  baseUrlSync(): string | undefined
  /** Current session & token usage snapshot recorded by this shim. */
  stats(): DoubaoStatsView
  /** Clear accumulated runtime session & token statistics. */
  resetStats(): void
  /**
   * The branch registry the sessions hook writes into.
   *
   * `index.ts` wraps `ctx.sessions.fork` and calls `noteFork` here; the shim
   * consumes pending forks on the child's first turn. Shared rather than
   * duplicated so the fork announcement and its consumption see one map.
   */
  branches(): BranchStore
  /** Release the port. */
  close(): Promise<void>
}

/** Minimal OpenAI chat request shape the shim accepts. */
interface InboundChatRequest {
  model?: string
  messages?: Array<{
    role?: string
    content?: unknown
    /** Present on `role: "tool"` messages. */
    tool_call_id?: string
    name?: string
    /** Historical assistant tool calls echoed back by OpenAI clients. */
    tool_calls?: TokenizableToolCall[]
  }>
  stream?: boolean
  stream_options?: {
    include_usage?: boolean
  }
  /**
   * Thinking level as spelled by the adapter's `thinkingLevelMap`
   * (minimal | low | medium | high, or null for off).
   */
  reasoning_effort?: string | null
  /**
   * Declared tools. Doubao ignores these on the wire; they are only used when
   * tool emulation is switched on, where they become the prompt contract.
   */
  tools?: InboundTool[]
}

/**
 * Translate the adapter's thinking-level spelling into a Doubao level id.
 *
 * The adapter already speaks catalog ids, and those are the same five the client
 * menu offers (低 / 中 / 高 / 极高 / 最高), so this is mostly a passthrough — but
 * pi-ai's own spellings can still arrive from a hand-written request, and those
 * collapse onto the nearest Doubao rung: `minimal` means 低, `medium` means 中.
 * An unrecognised or absent value leaves the default in place.
 */
function toDoubaoLevel(
  spelling: string | null | undefined,
): 'low' | 'mid' | 'high' | 'xhigh' | 'max' | undefined {
  switch (spelling) {
    case 'minimal':
    case 'low':    return 'low'
    case 'medium': return 'mid'
    case 'high':   return 'high'
    // Declared by the client menu for DeepSeek / Kimi / 2.1 Max. They used to be
    // clamped to 高 here, which made the top two rungs of those models unreachable.
    case 'xhigh':  return 'xhigh'
    case 'max':    return 'max'
    default:       return undefined
  }
}

/**
 * Name the model a request ASKED for, in words a user can read.
 *
 * Doubao's `model_item_key` values are opaque (`0`, `3`, `5`, `seed-lite-7b`),
 * so the wire key means nothing outside the client. Returning the name — and
 * naming the field `requested_model` rather than `model` — keeps the statement
 * inside what we actually know: this is what we sent, not what served the
 * reply. An id the catalog does not know is echoed verbatim with `unknown`, so
 * a typo cannot be mistaken for a valid model.
 */
function describeRequestedModel(key: string | undefined): {
  name: string
  item_key: string
  unknown?: boolean
} {
  // Strip a `<provider>/` prefix first: the picker hands down `doubao/5` while
  // every catalog key is the bare `5`. Without this the echo called a perfectly
  // known model `unknown: true` and showed the prefixed key in the UI.
  const bare = key === undefined
    ? undefined
    : (key.includes('/') ? key.slice(key.lastIndexOf('/') + 1) : key)
  if (bare === undefined) {
    const fallback = findDoubaoModel(undefined)
    return { name: fallback.name, item_key: fallback.id }
  }
  // `known` means "this release has a display name for it", which is a narrower
  // question than "the key is real": a model the client menu discovered after this
  // build shipped is forwarded correctly but can only be echoed by its key.
  const discovered = liveModels().find((model) => model.id === bare)
  if (discovered !== undefined) return { name: discovered.name, item_key: bare }
  const known = DOUBAO_MODELS.some((model) => model.id === bare)
  return known
    ? { name: findDoubaoModel(bare).name, item_key: bare }
    : { name: bare, item_key: bare, unknown: true }
}

/**
 * Resolve the per-request upstream knobs from an inbound request.
 *
 * Without this the shim would silently discard the model the caller picked:
 * the inbound `model` is a catalog id that IS Doubao's `model_item_key`, and
 * `reasoning_effort` is the adapter's level spelling.
 */
export function requestOptions(
  parsed: {
    model?: string | undefined
    reasoning_effort?: string | null | undefined
  },
): {
  modelKey?: string
  reasoningLevel?: 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  skill?: DoubaoSkillName
  deepThink?: boolean
  taskMode?: boolean
} {
  const level = toDoubaoLevel(parsed.reasoning_effort)
  /**
   * The bare catalog id, with any `<provider>/` prefix removed.
   *
   * WHY THIS STRIP EXISTS. DSH addresses a model as `<provider>/<id>` — that is
   * what the picker hands down, and `doubao/5` is a perfectly normal value on
   * the wire. Every catalog lookup, however, is keyed on the BARE id (`5`,
   * `seed-lite-7b`, `person-glm-5-3-261111`). Comparing the prefixed string
   * silently missed every time, with two consequences that both looked like
   * unrelated bugs:
   *
   *   1. `isTaskModel('doubao/5')` is false, so a 「工作任务」 model fell through
   *      to the ordinary chat shape — no `runtime_type: 2`, no `tool_local`
   *      polling, and therefore no real `tool_call`. The turn degraded to the
   *      prompt-level tool emulation instead, which is exactly the reported
   *      symptom: tool round trips appearing as CHAT MESSAGES in the Doubao
   *      conversation rather than results posted to the tool-result endpoint.
   *   2. `liveModels().find(id === 'doubao/5')` missed as well, so a discovered
   *      `person-*` model lost its `taskMode` flag for the same reason.
   *
   * `isImageModel` already stripped the tail; this makes the same normalisation
   * the rule for the WHOLE path rather than one branch of it.
   */
  const modelId = parsed.model === undefined
    ? undefined
    : (parsed.model.includes('/') ? parsed.model.slice(parsed.model.lastIndexOf('/') + 1) : parsed.model)
  // 「豆包 生图」 is a DSH-side alias, not a Doubao model_item_key: Doubao has no
  // model by that name. Selecting it runs an ordinary chat turn under the
  // imageGen skill, which is what makes the reply carry a creation block. The
  // carrier model is the app's own default, with deepThink forced off so
  // Seedream draws immediately instead of reasoning or answering in text.
  if (isImageModel(modelId)) {
    return {
      modelKey: SKILL_CARRIER_MODEL_ID,
      skill: 'imageGen',
      deepThink: false,
    }
  }
  // A model the client menu discovered but this release's static catalog does not
  // name is still a real key, and its mode comes with it: the third-party models
  // are filed under 工作任务 (mode_id "3") with no 「工作任务」 prefix to spot them.
  const discovered = liveModels().find((model) => model.id === modelId)
  const taskModel = isTaskModel(modelId) || discovered?.taskMode === true
  const think = taskModel
    ? {}
    : {
        deepThink: parsed.reasoning_effort === 'off'
          ? false
          : process.env.DSH_DOUBAO_DEEP_THINK !== '0',
      }
  return {
    ...think,
    // The BARE id: Doubao's `model_item_key` is `5`, never `doubao/5`. Sending
    // the prefixed form is what produced 710022004 on this path — the server saw
    // a model key it does not know, tied to a request that did not look like the
    // app's, and answered with the risk challenge. Verified 2026-11-26:
    // `model: 'doubao/5'` → 429 RISK_CHALLENGE, `model: '5'` → 200.
    ...modelId === undefined ? {} : { modelKey: modelId },
    ...level === undefined ? {} : { reasoningLevel: level },
    // Explicit, so a discovered task model keeps 工作任务 shape (conversation_mode 2,
    // mode_id 3, 256k token limit) instead of silently becoming an ordinary chat.
    ...taskModel ? { taskMode: true } : {},
  }
}

/**
 * Render generated images as Markdown so they survive a text-only transport.
 *
 * The OpenAI surface pi-ai speaks has no image part on the assistant side, so
 * the URL in text is what reaches the user — and it is also what makes the
 * Harness able to download the file afterwards.
 */
export function imageMarkdown(images: readonly DoubaoImage[]): string {
  if (images.length === 0) return ''
  return images
    .map((image, i) => `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`)
    .join('\n\n')
}

/**
 * IMAGEGEN_LOCAL_FILE: download the picture and reference it locally.
 *
 * The Harness renders local files reliably; a signed CDN URL in Markdown shows
 * up as 「图片无法预览」 (the `~tplv-…` segment breaks link parsing and the
 * origin may be blocked). Saving the bytes next to the session sidesteps both.
 *
 * Returns Markdown with the local path, or the remote URL when the download
 * fails — a broken preview is better than a missing picture.
 */
export async function imageMarkdownLocal(images: readonly DoubaoImage[]): Promise<string> {
  if (images.length === 0) return ''
  const dir = join(homedir(), '.dsh', 'doubao-images')
  const parts: string[] = []
  for (const [i, image] of images.entries()) {
    const fallback = `![豆包生图 ${i + 1}](${markdownSafeUrl(image.url)})`
    try {
      const res = await fetch(image.url)
      if (!res.ok) {
        parts.push(fallback)
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      mkdirSync(dir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      const file = join(dir, `doubao-${stamp}-${i + 1}.png`)
      writeFileSync(file, buf)
      parts.push(`![豆包生图 ${i + 1}](${file.replace(/\\/g, '/')})`)
    } catch {
      parts.push(fallback)
    }
  }
  return parts.join('\n\n')
}

/**
 * IMAGEGEN_URL_SAFE: make a CDN URL survive Markdown link parsing.
 *
 * Doubao's signed URLs carry `~tplv-…` and `x-signature=…%3D`. A bare `~` is the
 * strikethrough marker, so the link breaks and the Harness renders
 * 「图片无法预览：*」 instead of the picture. Percent-encoding the path segment
 * keeps the bytes identical while removing the ambiguous characters.
 */
function markdownSafeUrl(raw: string): string {
  if (typeof raw !== 'string' || raw === '') return ''
  // Split query off so its separators are not re-encoded.
  const q = raw.indexOf('?')
  const path = q === -1 ? raw : raw.slice(0, q)
  const query = q === -1 ? '' : raw.slice(q)
  const safePath = path.replace(/~/g, '%7E').replace(/\(/g, '%28').replace(/\)/g, '%29')
  const safeQuery = query.replace(/\(/g, '%28').replace(/\)/g, '%29')
  return safePath + safeQuery
}

/**
 * Flatten pi-ai's content shapes (string | block array) into plain text.
 *
 * Doubao's endpoint takes one `text_block`, so multimodal blocks are not
 * forwarded: this provider advertises text-only input and the adapter never
 * offers anything else.
 */
function flattenContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue }
    if (block && typeof block === 'object') {
      const record = block as { type?: string; text?: unknown; content?: unknown }
      if (typeof record.text === 'string') parts.push(record.text)
      else if (typeof record.content === 'string') parts.push(record.content)
    }
  }
  return parts.join('\n')
}

/**
 * Assemble the final prompt from the inbound transcript.
 *
 * Doubao's endpoint carries one user message; a multi-turn transcript is
 * flattened newest-last with role prefixes so the model still sees the
 * history. The system prompt is folded in as context rather than dropped.
 *
 * A `role: "tool"` message becomes a `[tool result] …` line, which is the exact
 * shape the tool contract promises — the model is asked to recognise that prefix,
 * so the two sides must not drift apart.
 */

/**
 * Whether this turn targets the image alias.
 *
 * DSH may spell the model id with a provider prefix (`doubao/image-gen`) or in
 * another case; a missed match silently falls back to the full agent prompt,
 * which is how framework text ended up drawn into the picture.
 */
function isImageModel(model: string | undefined): boolean {
  if (typeof model !== 'string' || model === '') return false
  const tail = model.includes('/') ? model.slice(model.lastIndexOf('/') + 1) : model
  return tail.trim().toLowerCase() === DOUBAO_IMAGE_MODEL_ID
}

/**
 * IMAGEGEN_PROMPT: pick the sentence the user actually typed.
 *
 * The transcript DSH hands us is not just that sentence: it carries the
 * developer prompt, a runtime snapshot, the skill catalog, the MCP listing and
 * memory pages, each as its own `user` message. Taking the last user message
 * therefore picked up a `<system-reminder>` block, and Doubao drew that text
 * into the picture — the reported "turn 1 step 1 / tup / tun" artefacts.
 *
 * A picture description is short and plain, so a message qualifies only when it
 * is bounded in length and carries no known marker or XML-ish wrapper.
 */
const FRAMEWORK_MARKERS: readonly string[] = [...INJECTED_CONTEXT_MARKERS]

/** Anything longer than this is machine context, not a picture request. */
const MAX_IMAGE_PROMPT_CHARS = 2000

function stripInjectedBlocks(text: string): string {
  return text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<hindsight_page_refresh>[\s\S]*?<\/hindsight_page_refresh>/g, '')
    .trim()
}

function looksLikeFramework(text: string): boolean {
  const head = text.slice(0, 400)
  if (head.startsWith('<')) return true
  if (/^[<\[]/.test(head) && head.includes('>')) return true
  return FRAMEWORK_MARKERS.some((marker) => head.includes(marker))
}

export function buildImagePrompt(
  all: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
  outgoing: ReadonlyArray<{ role?: string; content?: unknown; name?: string }>,
): string {
  const source = all.length > 0 ? all : outgoing
  let fallback = ''
  for (let i = source.length - 1; i >= 0; i -= 1) {
    const message = source[i]
    if (message === undefined) continue
    if ((message.role ?? 'user') !== 'user') continue
    const text = stripInjectedBlocks(flattenContent(message.content))
    if (text === '' || looksLikeFramework(text)) continue
    if (text.length <= MAX_IMAGE_PROMPT_CHARS) return text
    if (fallback === '') fallback = text.slice(0, MAX_IMAGE_PROMPT_CHARS)
  }
  return fallback
}

/**
 * True when this request is DSH's own COMPACTION SUMMARIZATION call.
 *
 * DSH compacts a conversation by asking the CURRENT model to summarize it. When
 * that model is Doubao, the request travels through this shim as an ordinary
 * chat turn with the SAME session key as the work conversation — and its
 * `conversation_id` would overwrite the stored one, so the next work turn gets
 * hung on the summarization thread. The user sees Doubao "open a new session"
 * with a long pasted context and the work interrupted mid-flight.
 *
 * The summarization system prompt is fixed and unmistakable: the compaction
 * engine asks for an exact Markdown skeleton starting with
 * `## Primary Request and Intent`. No legitimate user turn contains it.
 */
export function isCompactionSummarization(
  messages: ReadonlyArray<{ role?: string; content?: unknown }> | undefined,
): boolean {
  if (!Array.isArray(messages)) return false
  /**
   * The instruction arrives as the FINAL USER MESSAGE, not as a system prompt.
   *
   * Measured 2026-12-01 against the DSH compaction engine: "The summarization
   * model receives the system prompt and shadowed-region history ... followed by
   * one final user message: the compaction instruction below." An earlier version
   * of this detector looked only at `role === 'system'` and therefore never
   * matched — every compaction still went to Doubao (35897 tokens spent on one
   * session, and its summaries polluted the work conversation).
   *
   * Both roles are scanned now, and the marker is the fixed opening sentence,
   * which no ordinary user turn contains.
   */
  for (const message of messages) {
    const role = message?.role
    if (role !== 'system' && role !== 'user') continue
    const text = flattenContent(message.content)
    if (text.includes('acting as a compaction engine')) return true
    if (text.includes('## Primary Request and Intent') && text.includes('## Key Technical Concepts')) return true
  }
  return false
}

/**
 * True when this is DSH's session-TITLE generation call.
 *
 * DSH titles a session with a separate LLM request whose system prompt starts
 * with this fixed sentence. When the model is Doubao that request costs quota
 * and produces a label different from the name Doubao already stores for the
 * conversation. We answer it locally with the real Doubao name instead.
 */
/**
 * Extract the first human message from DSH's title-generation request.
 *
 * The request body embeds the user's original messages as a JSON array:
 *   `Generate the session title from this JSON array of human messages:\n[{"seq":10,"text":"..."}]`
 * The user's own first sentence is the best possible title — it needs no LLM
 * call and no Doubao round trip, and it works at seq 16 BEFORE the conversation
 * id exists (the usual case for a fresh session).
 */
export function titleFromGenerationRequest(messages: ReadonlyArray<{ role?: string; content?: unknown }> | undefined): string | undefined {
  if (!Array.isArray(messages)) return undefined
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const text = flattenContent(message.content)
    const match = /\[\s*\{[\s\S]*?"text"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text)
    if (match?.[1] === undefined) continue
    try {
      const decoded = JSON.parse(`"${match[1]}"`) as string
      // Keep the text BYTE-IDENTICAL to the original user message: the caller
      // hashes it to look up the work session's conversation id, and any
      // whitespace normalisation would produce a different sessionKey.
      if (decoded.trim() === '') return undefined
      return decoded
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Condense a raw user request into a short session title, locally.
 *
 * Doubao's own title is a terse noun phrase ("dsh实装分类插件及代码阅读"),
 * not a copy of the sentence. When the title request arrives BEFORE the work
 * request (measured: 14:27:31.418 vs .637) no conversation id exists yet, so
 * no Doubao lookup can help. A local rewrite keeps the title useful without a
 * second LLM call or a second Doubao conversation.
 */
export function condenseTitle(raw: string): string {
  let text = raw.trim()
  // Drop leading你的人称/指令铺垫: "你找到当前…", "帮我看看…", "请…"
  text = text.replace(/^(?:你|请|帮我|麻烦你|帮忙)(?:找到|看看|查看|查一下|帮我)?\s*/u, '')
  text = text.replace(/^当前/u, '')
  // "并阅读相关代码" → "及代码阅读"; turn instruction verbs into noun phrases.
  text = text.replace(/并阅读相关代码/gu, '及代码阅读')
  text = text.replace(/并阅读/gu, '及阅读')
  text = text.replace(/阅读一下/gu, '阅读')
  text = text.replace(/看一下/gu, '')
  text = text.replace(/相关/gu, '')
  // Strip trailing punctuation and collapse whitespace.
  text = text.replace(/[。！？，,.;:：\s]+$/u, '').replace(/\s+/g, ' ').trim()
  if (text === '') return raw.trim().slice(0, 40)
  return text.length > 40 ? `${text.slice(0, 40)}…` : text
}

export function isTitleGeneration(messages: ReadonlyArray<{ role?: string; content?: unknown }> | undefined): boolean {
  if (!Array.isArray(messages)) return false
  for (const message of messages) {
    if (message?.role !== 'system') continue
    const text = flattenContent(message.content)
    if (text.includes('Create a concise title for an AI coding-assistant session')) return true
  }
  // DSH does NOT put the title system prompt in `messages[].role=system` — it
  // passes it as a separate `system` field and sends only ONE `role=user`
  // message: "Generate the session title from this JSON array of human
  // messages: [...]". That message is the reliable in-transcript marker; a
  // system-role check alone NEVER fires and the title request falls through as
  // a normal (empty-tools) task turn, creating a SECOND Doubao conversation.
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const text = flattenContent(message.content)
    if (text.startsWith('Generate the session title from this JSON array of human messages')) return true
  }
  return false
}

export function buildPrompt(
  messages: Array<{
    role?: string
    content?: unknown
    name?: string
    tool_calls?: TokenizableToolCall[]
  }> | undefined,
): string {
  if (!Array.isArray(messages) || messages.length === 0) return ''
  const turns: string[] = []
  for (const message of messages) {
    const text = flattenContent(message.content)
    const role = message.role ?? 'user'
    if (role === 'tool') {
      if (text) turns.push(toolResultAsText(message.name, text))
      continue
    }
    // Replay an assistant turn that carried tool calls back into the prompt as
    // the same ```doubao-tool fence the model is asked to emit, so a continued
    // conversation keeps the call/result pairing the emulation depends on. An
    // assistant message can have empty content but non-empty tool_calls, so this
    // branch must run BEFORE the empty-text skip below.
    if (role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      const fencedCalls = message.tool_calls
        .map((tc) => {
          const fnName = tc.function?.name ?? ''
          const rawArgs = tc.function?.arguments
          // arguments is typed `unknown` (OpenAI wire = JSON string, but a caller
          // may hand us an already-parsed object). Only parse when it is a string.
          let parsedArgs: unknown = rawArgs ?? {}
          if (typeof rawArgs === 'string') {
            try {
              parsedArgs = JSON.parse(rawArgs)
            } catch {
              /* keep the raw string when it is not valid JSON */
            }
          }
          return `\`\`\`doubao-tool\n${JSON.stringify({ name: fnName, arguments: parsedArgs })}\n\`\`\``
        })
        .join('\n\n')
      const trimmed = text.trim()
      const combined = trimmed ? `${trimmed}\n\n${fencedCalls}` : fencedCalls
      turns.push(`[assistant] ${combined}`)
      continue
    }
    if (!text) continue
    turns.push(role === 'user' ? text : `[${role}] ${text}`)
  }
  return turns.join('\n\n')
}

/**
 * Room left under the hard body ceiling for the JSON envelope, headers and the
 * fields the shim adds around the prompt (model keys, client_meta, ext).
 */
const DOUBAO_BODY_SAFETY_BYTES = 8_192
/** Conservative prompt target, below the measured 256 KiB rejection wall. */
const DOUBAO_PROMPT_BUDGET_BYTES = 220_000

/**
 * Fit the outgoing transcript under Doubao's byte ceiling, dropping the OLDEST
 * turns first.
 *
 * This is the backstop the token-based compactor cannot provide. Compaction
 * reasons in TOKENS against the declared window, but the server rejects on the
 * UTF-8 BYTES of the finished request — and the finished request includes the
 * tool contract, which is appended after the transcript and is invisible to the
 * token meter (131 real DSH schemas measure ~139 KB on their own). So a session
 * can sit comfortably under the token threshold and still be rejected, which is
 * exactly the loop this ends.
 *
 * Keeps the newest turns and always keeps the final message, because that is
 * the turn being answered. Truncating an earlier turn is lossy; dropping the
 * question would be wrong.
 */
export function fitPromptToByteBudget<T extends { role?: string; content?: unknown }>(
  messages: readonly T[],
  contractText: string,
): { messages: T[]; dropped: number; truncated: boolean } {
  const budget = DOUBAO_PROMPT_BUDGET_BYTES - DOUBAO_BODY_SAFETY_BYTES - Buffer.byteLength(contractText, 'utf8')
  const bytes = (list: readonly T[]): number => Buffer.byteLength(buildPrompt(list as never), 'utf8')
  if (bytes(messages) <= budget) return { messages: [...messages], dropped: 0, truncated: false }
  if (messages.length === 0) return { messages: [], dropped: 0, truncated: false }

  // Newest-first prefix: keep the tail, grow it while it still fits.
  let keep = 1
  while (keep < messages.length && bytes(messages.slice(messages.length - keep - 1)) <= budget) keep += 1
  const kept = messages.slice(messages.length - keep)
  const dropped = messages.length - keep
  if (bytes(kept) <= budget) return { messages: kept, dropped, truncated: false }

  // A single message is still over budget. Cut its text, keeping the tail (the
  // end of the last user message is what the turn is about).
  const last = kept[kept.length - 1]!
  const text = typeof last.content === 'string' ? last.content : JSON.stringify(last.content ?? '')
  const overshoot = bytes(kept) - budget
  const charsToCut = Math.min(text.length, Math.max(0, overshoot) + 1)
  const clipped = { ...last, content: text.slice(charsToCut) } as T
  return { messages: [clipped], dropped, truncated: true }
}

export interface DoubaoShimOptions {
  /**
   * Resolve credentials per request, so a re-login is picked up without a
   * restart. Receives the DSH session id (when present) so a conversation bound
   * to a specific account keeps using that account. The default resolver honours
   * the same per-session binding.
   */
  resolveCredentials?: (sessionId?: string) => DoubaoCredentials
  /**
   * Whether to simulate tool calling in the prompt.
   *
   * Read per request (not once at construction) because the user can flip the
   * setting without restarting the host.
   */
  toolEmulation?: () => boolean
  /** Optional shared stats tracker; defaults to a per-shim instance. */
  stats?: DoubaoStatsTracker
  /**
   * Rename a DSH session after the fact. Injected by the host adapter so the
   * title request can answer instantly with a local title, then correct it
   * once Doubao's own (asynchronously generated) conversation name is known.
   * Returns true when the rename landed.
   */
  renameSession?: (sessionId: string, title: string) => Promise<boolean>
  /**
   * Read the per-session title prefix setting live. Applied to both the local
   * provisional title and the Doubao-corrected title.
   */
  titlePrefix?: () => { enabled: boolean; prefix: string }
}

/**
 * The `error.type` / `error.code` string for one class of failure.
 *
 * pi-ai's retry policy reads these names, so they are a contract, not cosmetics:
 * a non-retryable failure that says TIMEOUT invites a retry storm that cannot
 * succeed.
 */
/**
 * Doubao's request-body ceiling, in UTF-8 bytes of message text.
 *
 * Measured 2026-11-22 against the live endpoint: 262,144 ASCII characters are
 * accepted and 262,145 are rejected with 710020202, so the bound is exactly
 * 256 KiB on the encoded text. Tokens are NOT the unit here — the server
 * answers "common invalid param" rather than a context-length error, which is
 * why this used to surface as an unactionable parameter failure.
 */
const DOUBAO_MAX_BODY_BYTES = 262_144

/**
 * Re-label an invalid-param rejection as a context overflow when the prompt is
 * provably over the ceiling.
 *
 * The two causes share one server code, so the size is what tells them apart —
 * and the size is something we can measure locally before spending a retry.
 */
export function overflowIfOversized(error: unknown, prompt: string): unknown {
  if (!isInvalidParamFailure(error)) return error
  const bytes = Buffer.byteLength(prompt, 'utf8')
  if (bytes <= DOUBAO_MAX_BODY_BYTES) return error
  // The English marker is load-bearing: the host classifies overflow by matching
  // provider wording, and a purely Chinese sentence matches none of its
  // patterns — the failure would reach the user as an unclassified error even
  // though we know exactly what it is.
  return new DoubaoUpstreamError(
    `context window exceeded: 豆包请求体 ${bytes} 字节，超过上限 ${DOUBAO_MAX_BODY_BYTES} 字节（256 KiB）。`
      + '请压缩上下文或缩短单条消息后重试。',
    undefined,
    false,
    { kind: 'context_overflow' },
  )
}

export function errorCodeFor(kind: DoubaoErrorKind, retryable: boolean): string {
  // The host's own overflow classifier keys on this exact code; reporting
  // "SERVER" here is what made an oversized prompt look like a broken upstream.
  if (kind === 'context_overflow') return 'CONTEXT_WINDOW_EXCEEDED'
  // 710022004 is a slider CAPTCHA, not bandwidth rate limiting. The host retries
  // RATE_LIMIT up to five times by default, which both cannot clear the challenge
  // and makes it stricter. A provider-specific code keeps it out of that retry set.
  if (kind === 'rate_limited') return 'RISK_CHALLENGE'
  if (kind === 'quota_exhausted') return 'RATE_LIMIT'
  // A policy refusal is neither a transient fault nor a rate limit; naming it
  // keeps it out of the host's retry set and tells the user what to change.
  if (kind === 'content_blocked') return 'CONTENT_BLOCKED'
  if (kind === 'network') return retryable ? 'TIMEOUT' : 'SERVER'
  return 'SERVER'
}

/**
 * Forget a session the server has rejected.
 *
 * Both the in-memory copy and the sealed one on disk: the sealed session has no
 * TTL (its real deadline is the server's, not a local clock), so leaving it in
 * place would hand the rejected cookie back on every later request — with the
 * card still showing a signed-in account, which makes the user's fix (「重新登录」)
 * look like it did nothing.
 */
function revokeSession(): void {
  invalidateCredentialCache()
  clearCredentialCache()
}

/**
 * Per-request cancellation and liveness.
 *
 * Two failures share one root cause: nothing ever told the upstream turn to
 * stop. A client that hung up (Stop button, window closed, Harness shutting
 * down) left Doubao generating for minutes — spending quota on an answer nobody
 * would read — and a stream that went silent held the request open with no way
 * out. Both end in `signal` being aborted, which reaches the socket through
 * `fetch`, not just our side of it.
 *
 * `release` is wired to the response's own terminal events so every exit path
 * (finished, failed, client gone) tears the watchdog down without each branch
 * having to remember.
 */
export function createRequestLifecycle(
  res: ServerResponse,
  options: { idleMs?: number; onCancel?: () => void; ignoreTransportClose?: boolean } = {},
): { signal: AbortSignal; onActivity: () => void; clientGone: () => boolean; release: () => void } {
  const idleMs = options.idleMs ?? DOUBAO_STREAM_IDLE_TIMEOUT_MS
  const onCancel = options.onCancel
  /**
   * task 路径专用：忽略 res.close/socket.close 作为取消信号。
   *
   * keep-alive 下 DSH 的连续 task 请求共享一个 TCP socket：前一个请求 end
   * 后 socket 回收，正在处理的后一个请求会收到 `res.close
   * {writableEnded:false, destroyed:true}`，但客户端并没有 abort（trace 里
   * 没有 request aborted）。若把它当取消，会误中断豆包服务端任务，表现为
   * 任务莫名停止、DSH 又重发同样消息。task 的取消改由 req.aborted 和
   * orphan timer 负责。默认 false 保留通用 lifecycle 语义。
   */
  const ignoreTransportClose = options.ignoreTransportClose === true
  const abort = new AbortController()
  let gone = false
  const onClose = (): void => {
    trace('lifecycle', 'response close', { writableEnded: res.writableEnded, destroyed: res.destroyed })
    if (res.writableEnded) return
    if (ignoreTransportClose) {
      trace('lifecycle', 'response close ignored (task shared-socket)', { destroyed: res.destroyed })
      return
    }
    if (gone) return
    gone = true
    trace('lifecycle', 'client gone — aborting upstream')
    if (onCancel !== undefined) onCancel()
    abort.abort()
  }
  res.on('close', onClose)
  /**
   * THE SOCKET CLOSING IS THE CANCELLATION — but only while a task is
   * still suspended.
   *
   * A stopped task turn has usually already written its response (it
   * returns tool_calls and ends), so `writableEnded` is true and the
   * response-close handler ignores it. The socket closing afterwards is
   * the remaining evidence the caller left.
   *
   * The guard matters: keep-alive teardown also closes sockets, and
   * interrupting a live task on an idle-connection recycle would be worse
   * than missing a stop. Only a socket that closes while THIS request is
   * mid-flight (response not ended) is unambiguous, so that is what is
   * acted on here; the task path additionally checks for a suspended
   * pending entry before interrupting.
   */
  res.req?.on('aborted', () => {
    if (gone) return
    gone = true
    trace('lifecycle', 'request aborted — cancellation')
    if (onCancel !== undefined) onCancel()
    abort.abort()
  })
  /**
   * THE SOCKET CLOSING, with no `writableEnded` guard.
   *
   * A stopped task turn has ALREADY written its response (it returns the
   * tool_calls and ends), so `writableEnded` is true in exactly the case this
   * exists for — measured 2026-12-02 19:34:52 `response close
   * {writableEnded: true}` then 19:34:56 `socket close`, no break sent.
   *
   * `abort()` is deliberately NOT called here: an already-finished request
   * has nothing left to abort, and aborting one would make a normal
   * keep-alive teardown look like a cancellation. Only `onCancel` runs, and
   * it decides from the SUSPENDED TASK state whether this was a stop.
   */
  const onSocketClose = (): void => {
    if (ignoreTransportClose) return
    if (gone) return
    gone = true
    trace('lifecycle', 'socket closed')
    if (onCancel !== undefined) onCancel()
  }
  res.socket?.on('close', onSocketClose)

  let timer: ReturnType<typeof setTimeout> | undefined
  const disarm = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  /** Reset the watchdog: an upstream delta is proof of life. */
  const onActivity = (): void => {
    disarm()
    timer = setTimeout(() => {
      abort.abort(new Error(
        `豆包 ${Math.round(idleMs / 1000)} 秒内没有返回任何数据，已中止本次请求。`,
      ))
    }, idleMs)
    timer.unref?.()
  }
  const release = (): void => {
    disarm()
    res.off('close', onClose)
    res.socket?.off('close', onSocketClose)
  }
  res.once('finish', release)
  res.once('close', release)
  onActivity()
  return { signal: abort.signal, onActivity, clientGone: () => gone, release }
}

export function createDoubaoShim(options: DoubaoShimOptions = {}): DoubaoShim {
  /**
   * How long a SUSPENDED task may sit with no follow-up request before it is
   * treated as CANCELLED and the server reply is interrupted.
   *
   * MEASURED 2026-12-03：旧值 12s 是纯粹的误伤源。它从 task park（工具交给
   * DSH 执行）那一刻开始计时，把**工具执行时间**也算进了"用户停止"的判据。
   * 而 DSH 自带 180s 工具转后台机制：工具执行期间最长 180s 就会发一条
   * 「本工具已转后台」的消息给模型（即一次新请求到达 shim），于是
   * clearOrphanBreak 会取消 timer。
   *
   * 所以这个超时必须 > 180s：
   *   - 工具 <180s 完成  → 结果请求回来，timer 取消
   *   - 工具 >180s       → 转后台通知请求回来，timer 取消
   *   - 用户真的停止     → 180s 过去仍无任何请求 → 这里才 break 服务端
   * 240s 留 60s 余量，覆盖 DSH 转后台的消息传递延迟。
   */
  const ORPHAN_BREAK_MS = 240_000
  const orphanTimers = new Map<string, ReturnType<typeof setTimeout>>()

  /**
   * The reply id currently generating for each session, kept OUTSIDE the
   * request that discovered it.
   *
   * A cancellation can arrive before the task has parked (the 800 ms turn
   * start-up plus the first poll), so `pendingTasks` is still empty while the
   * id is already known from the SSE ACK. Without this map that stop could
   * not be forwarded upstream at all.
   */
  const liveReplies = new Map<string, { conversationId: string; replyMessageId: string }>()
  /**
   * Interrupt the server when a suspended task is abandoned.
   *
   * WHY THIS IS NEEDED. A stop does not reach this process as a cancellation:
   * the task request already returned its tool_calls and the response ended,
   * so no `close`/abort fires (measured 2026-12-02: zero break attempts, and
   * Doubao kept dispatching tools). The one observable fact is that DSH stops
   * calling back, so a timer started at suspension is the reliable detector.
   */
  const scheduleOrphanBreak = (key: string | undefined): void => {
    if (key === undefined) return
    const existing = orphanTimers.get(key)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      orphanTimers.delete(key)
      const pending = pendingTasks.get(key)
      if (pending === undefined) return
      if (pending.replyMessageId === '' || pending.conversationId === '') return
      trace('shim', 'suspended task abandoned — breaking server reply', { conv: pending.conversationId.slice(0, 10) })
      pendingTasks.clear(key)
      void breakStreamMessage(
        pending.accountId === undefined
          ? loadDoubaoCredentials()
          : loadCredentialsForAccount(pending.accountId),
        {
          conversationId: pending.conversationId,
          replyMessageId: pending.replyMessageId,
        },
      ).then((ok) => {
        trace('shim', 'orphan break result', { ok })
      })
    }, ORPHAN_BREAK_MS)
    timer.unref?.()
    orphanTimers.set(key, timer)
  }

  /** A follow-up arrived: the task is alive, so cancel any orphan timer. */
  const clearOrphanBreak = (key: string | undefined): void => {
    if (key === undefined) return
    const timer = orphanTimers.get(key)
    if (timer !== undefined) {
      clearTimeout(timer)
      orphanTimers.delete(key)
    }
  }

  // Default honours per-session account bindings; a conversation created on
  // account B keeps using B even after the active account changes elsewhere.
  const resolveCredentials = options.resolveCredentials ?? loadCredentialsForSession

  /**
   * Doubao conversation ids by transcript opening.
   *
   * The Harness resends the whole transcript every turn, so continuity has to be
   * inferred; see `doubao-session.ts` for the rule and why it is conservative.
   *
   * Persisted to disk next to the plugin settings: a host restart must not turn
   * a long-lived session into a brand-new conversation upstream — the user sees
   * 「开了个新会话」 instead of the thread continuing.
   */
  const sessions = new ConversationStore(
    undefined,
    undefined,
    join(homedir(), '.dsh', 'dsh-connect-doubao-conversations.json'),
  )
  /**
   * DSH session id → upstream thread, plus the forks the sessions hook announced.
   *
   * WHY A SECOND STORE. `ConversationStore` is keyed by a transcript opening,
   * and a FORK's child has the parent's opening BY CONSTRUCTION — that is what a
   * fork is. Only the DSH session id can tell the two apart, and it arrives as
   * the `session_id` header pi-ai sends (compat flags in `doubao-adapter.ts`).
   * See `doubao-branch.ts` for the branch protocol and the enable rule.
   */
  const branches = new BranchStore(
    undefined,
    undefined,
    join(homedir(), '.dsh', 'dsh-connect-doubao-branches.json'),
  )
  const statsTracker = options.stats ?? new DoubaoStatsTracker()

  /** Prompt-level tool calling; ON by default so Doubao can drive local tools. */
  const emulationOn = options.toolEmulation ?? (() => true)

  // Per-process shared secret. In memory only; pi-ai sends it as
  // `Authorization: Bearer`, the shim validates it, and it is never
  // forwarded upstream — Doubao authenticates on its own cookie jar.
  const SHARED_SECRET = randomBytes(32).toString('base64url')

  /** Constant-time bearer check; absent or mismatched bearers are rejected. */
  function bearerOk(req: IncomingMessage): boolean {
    const header = req.headers.authorization
    if (typeof header !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(header.trim())
    if (match === null) return false
    const presented = match[1] as string
    const a = Buffer.from(presented)
    const b = Buffer.from(SHARED_SECRET)
    if (a.length !== b.length) return false
    return timingSafeEqual(a, b)
  }

  /** Read a size-capped request body. Rejects over-limit and wrong content types. */
  function readBody(req: IncomingMessage): Promise<Buffer | undefined> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = []
      let size = 0
      let aborted = false
      req.on('data', (chunk: Buffer) => {
        if (aborted) return
        size += chunk.length
        if (size > MAX_BODY_BYTES) {
          aborted = true
          resolve(undefined)
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => { if (!aborted) resolve(Buffer.concat(chunks)) })
      req.on('error', () => { if (!aborted) resolve(undefined) })
    })
  }

  const server: Server = createServer((req, res) => {
    void handle(req, res)
  })

  const ready = new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })

  // Loopback only, ephemeral port.
  server.listen(0, '127.0.0.1')

  const baseUrl = async (): Promise<string> => {
    await ready.catch(() => {})
    const address = server.address()
    if (address === null || typeof address === 'string') {
      throw new Error('doubao shim has no listening address')
    }
    return `http://127.0.0.1:${address.port}`
  }

/** Translate one Doubao failure into the OpenAI error envelope pi-ai expects. */
  function writeFailure(res: ServerResponse, error: unknown): void {
    // A socket that already went away must not be written to: the client asked
    // for nothing and the write only produces EPIPE noise.
    if (res.writableEnded || res.destroyed) return
    /**
     * A CLIENT CANCELLATION MUST NOT LOOK RETRYABLE.
     *
     * Aborting the upstream produces a transport error, which this shim
     * classifies as `network` and reports with a retryable code. pi-ai then
     * retries the turn — and the retry opens a BRAND-NEW Doubao task that
     * keeps working after the user pressed stop (measured 2026-12-03:
     * `request start` 69 ms before the cancel, then a fresh `turn begin` with
     * `conversationId: "(new)"` and a new reply id).
     *
     * The user asked for this turn to end, so it is final: no error body (the
     * socket is gone anyway) and an explicit non-retryable header.
     */
    // The socket being gone means nobody is waiting for an error, and
    // reporting one would invite a retry of work the user stopped.
    if (res.destroyed || res.socket?.destroyed === true) {
      trace('shim', 'turn ended by client cancellation — not retryable')
      return
    }
    const kind: DoubaoErrorKind = error instanceof DoubaoUpstreamError
      ? classifyDoubaoFailure(error)
      : 'network'
    const message = (error as Error)?.message ?? 'Doubao upstream failed'
    const status = KIND_STATUS[kind]
    // The retry flag is decided by the failure, not by its class: a transport
    // error before any byte is worth retrying, while an HTTP 400 or a truncated
    // stream is not. Only genuinely transient failures may carry a retryable
    // code, otherwise a slider challenge would burn the whole retry budget
    // before failing, and an internal bug would look like a timeout.
    const retryable = isRetryableFailure(error)
    if (!res.headersSent) res.setHeader('x-should-retry', retryable ? 'true' : 'false')
    writeOpenAIError(res, status, errorCodeFor(kind, retryable), message)
  }

  /** Stream a completion as OpenAI SSE chunks. */
  /**
   * Stream one completion back as OpenAI-shaped SSE chunks.
   *
   * `parsed` is needed for the model and thinking level: the prompt alone says
   * nothing about which of them the caller picked.
   *
   * `emulate` switches the reply handling: instead of forwarding text deltas as
   * they arrive, the whole turn is collected and the tool fence is parsed out.
   * Streaming a fence cannot work — the call is only knowable once its JSON is
   * complete — and an emulated turn is slow enough (~11.5s measured) that
   * losing incrementality costs nothing a user would notice.
   */
  async function streamCompletion(
    res: ServerResponse,
    prompt: string,
    parsed: InboundChatRequest,
    upstreamOptions: ChatRequestOptions,
    remember: (
      conversationId: string | undefined,
      result?: { messageId?: string | undefined; replyMessageId?: string | undefined },
    ) => void,
    forget: () => void,
    emulate: boolean,
    lifecycle: {
      /** Aborted when the client went away or the stream went silent. */
      signal: AbortSignal
      /** Called on every upstream delta, to reset the idle watchdog. */
      onActivity: () => void
      /** True when the request's client disconnected before we finished. */
      clientGone: () => boolean
    },
    accounting: {
      modelId: string
      sessionKey: string | undefined
      dshSessionId?: string | undefined
      isContinuationTurn: boolean
      cachedPrefixMessages: number
      emulatedContractText: string
      /**
       * 「工作任务」 turn.
       *
       * The decode window cannot use `firstTokenAt → completedAt` here: the
       * agent's generation happens across the WHOLE background tool loop (often
       * minutes), but its answer text arrives in ONE `onText` burst at the very
       * end. That burst sets `firstTokenAt` milliseconds before `completedAt`,
       * and `tokens / 0.00xs` produced absurd readouts like 72,273 tok/s. The
       * honest window for a task turn is the full turn duration.
       */
      isTaskTurn?: boolean
      /** Reply handle carried from a previous leg, for break-on-cancel. */
      replyMessageId?: string
      /** Conversation the reply belongs to. */
      conversationId?: string
    },
  ): Promise<void> {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    })

    const chunkId = `doubao-${randomBytes(8).toString('hex')}`
    const created = Math.floor(Date.now() / 1000)
    const chatStartedAt = Date.now()
    /** Credentials this turn runs on, for same-account cancel/orphan breaks. */
    const turnCredentials = (upstreamOptions as ChatRequestOptions & { credentials?: DoubaoCredentials }).credentials
    /**
     * The assistant reply id last seen on the stream, kept so a client
     * cancellation can interrupt the SERVER (closing our socket does not).
     */
    let lastKnownReply: { conversationId: string; replyMessageId: string } | undefined =
      (accounting.replyMessageId !== undefined && accounting.replyMessageId !== '')
        ? { conversationId: accounting.conversationId ?? '', replyMessageId: accounting.replyMessageId }
        : undefined
    /**
     * Interrupt the SERVER when this request is cancelled.
     *
     * Closing our socket does not stop Doubao: the server keeps generating
     * and its agent keeps dispatching tools into a conversation nobody
     * reads. Wired to the abort SIGNAL (not the catch block) because a
     * cancellation often settles without throwing, and a task turn's work
     * happens in a background pump that never re-enters the catch.
     */
    const breakOnAbort = (): void => {
      if (lastKnownReply === undefined) return
      const target = lastKnownReply
      lastKnownReply = undefined
      void breakStreamMessage(
        turnCredentials === undefined
          ? loadDoubaoCredentials()
          : reloadCredentialsFor(turnCredentials),
        target,
      ).then((ok) => {
        trace('shim', 'doubao reply break on client cancel', { ok, conv: target.conversationId.slice(0, 10) })
      })
    }
    if (lifecycle.signal.aborted) breakOnAbort()
    else lifecycle.signal.addEventListener('abort', breakOnAbort, { once: true })
    let firstTokenAt: number | null = null
    const markFirstToken = (): void => {
      if (firstTokenAt === null) firstTokenAt = Date.now()
    }

    const sendRaw = (payload: unknown): void => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(payload)}\n\n`)
      }
    }
    const sendChunk = (payload: { choices: unknown[]; usage?: unknown }): void => {
      sendRaw({
        id: chunkId,
        object: 'chat.completion.chunk',
        created,
        model: accounting.modelId,
        ...payload,
      })
    }

    let roleSent = false
    const callOnce = (options: ChatRequestOptions): ReturnType<typeof chat> =>
      chat(prompt, {
        ...options,
        signal: lifecycle.signal,
        callbacks: {
          // Private reasoning is forwarded as `reasoning_content`, the field
          // OpenAI-compatible clients read for it. It is NOT mixed into
          // `content`: a client that does not understand it simply ignores it,
          // which is the right degradation.
          onThinking: (delta) => {
            lifecycle.onActivity()
            if (delta !== '') markFirstToken()
            if (!roleSent) {
              sendChunk({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
              roleSent = true
            }
            sendChunk({ choices: [{ index: 0, delta: { reasoning_content: delta }, finish_reason: null }] })
          },
          onText: (delta) => {
            lifecycle.onActivity()
            // In emulated mode the fence is still forming, so nothing can be
            // forwarded live; the whole turn is parsed after it completes.
            if (emulate) return
            if (delta !== '') markFirstToken()
            if (!roleSent) {
              sendChunk({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })
              roleSent = true
            }
            sendChunk({ choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] })
          },
        },
      })
    try {
      /**
       * A continuation the server rejects with 710020202 ("common invalid
       * param") means the remembered thread is gone — expired upstream, or
       * deleted. The conversation id is the only parameter that differs from a
       * fresh request, so retrying it fails identically forever and the whole
       * session stays broken until the local TTL drops it.
       *
       * Fix: forget the dead id and re-issue the turn as a NEW conversation
       * within the same request. Re-uploading the transcript costs tokens; a
       * turn that can never succeed costs the user the session.
       */
      let result: Awaited<ReturnType<typeof chat>>
      try {
        result = await callOnce(upstreamOptions)
      } catch (error) {
        if (!isInvalidParamFailure(error)) throw error
        /**
         * The SAME code covers two different causes, and they need opposite
         * handling:
         *
         *   a. a continuation whose remembered thread is gone (expired, or
         *      deleted upstream) — retry as a NEW conversation;
         *   b. a prompt that exceeds Doubao's own 256 KiB request-body ceiling,
         *      measured on the UTF-8 bytes of the message text. Retrying cannot
         *      help: the body is just as large the second time.
         *
         * Only (a) is worth a second attempt, and only when dropping the id
         * actually shrinks the request. Everything else is surfaced as a
         * context-overflow failure so the host can compact and retry, instead
         * of reporting a generic "invalid param" the user cannot act on.
         */
        if (!accounting.isContinuationTurn) throw overflowIfOversized(error, prompt)
        forget()
        const fresh: ChatRequestOptions = { ...upstreamOptions }
        delete fresh.conversationId
        delete fresh.continueConversation
        try {
          result = await callOnce(fresh)
        } catch (retryError) {
          throw isInvalidParamFailure(retryError) ? overflowIfOversized(retryError, prompt) : retryError
        }
      }
      // Only a completed turn teaches us the thread id; a failed one leaves the
      // previous mapping alone so the next attempt can still continue it.
      // Keep the reply handle so a later cancellation can interrupt the
      // SERVER, not just our socket.
      if (result.replyMessageId !== undefined && result.conversationId !== undefined
        && result.replyMessageId !== '' && result.conversationId !== '') {
        lastKnownReply = { conversationId: result.conversationId, replyMessageId: result.replyMessageId }
        // Mirror into the shim-level map so a cancellation that arrives
        // before the next park can still interrupt this reply.
        if (accounting.sessionKey ?? '' !== undefined) liveReplies.set(accounting.sessionKey ?? '', lastKnownReply)
      }
      remember(result.conversationId, result)
      if (!roleSent) sendChunk({ choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] })

      let finishReason = 'stop'
      let visibleAnswerText = result.text
      let calls: EmulatedToolCall[] = []
      /**
       * TASK TURNS EMIT TOOLS TOO — and they must not depend on `emulate`.
       *
       * `emulate` describes the PROMPT-LEVEL fallback (a ```doubao-tool fence the
       * model is asked to write, parsed back out). A 「工作任务」 turn never uses
       * that: its tools are real `tool_call` frames from the server, already
       * converted to DSH calls by `taskToolCallToDshCall`. Gating this block on
       * `emulate` therefore dropped exactly the calls the task path had just
       * produced, and the host saw a task that "answered nothing".
       */
      const serverCalls = result.toolCalls ?? []
      if (process.env.DSH_DOUBAO_TRACE_TASK === '1') process.stderr.write('[shim] result.toolCalls=' + serverCalls.length + ' emulate=' + emulate + '\n')
      if (emulate || serverCalls.length > 0) {
        const parsedCalls = emulate
          ? parseToolCalls(result.text, parsed.tools ?? [])
          : { calls: [] as EmulatedToolCall[], text: result.text, rejectedCalls: false }
        calls = [...parsedCalls.calls, ...serverCalls]
        visibleAnswerText = parsedCalls.text
        /**
         * A TURN THAT ONLY HANDS OVER TOOLS SENDS NO CONTENT.
         *
         * The old code sent a single space (`' '`) as the visible delta so the
         * stream "had" a first token. DSH reads a response whose only content is
         * whitespace as EMPTY and reports
         * `model "…" returned a completed response with no content`, then retries
         * and finally surfaces a failure — even though the `tool_calls` item in
         * the same frame was valid and the host went on to run it. Emitting no
         * content delta at all, with `finish_reason: 'tool_calls'`, is both honest
         * and what the host expects for a pure tool turn.
         */
        const hasVisibleText = parsedCalls.text.trim() !== ''
        if (hasVisibleText || calls.length > 0) markFirstToken()
        if (hasVisibleText) {
          sendChunk({ choices: [{ index: 0, delta: { content: parsedCalls.text }, finish_reason: null }] })
        }
        calls.forEach((call: EmulatedToolCall, index: number) => {
          sendChunk({
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index,
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: call.arguments },
                }],
              },
              finish_reason: null,
            }],
          })
        })
        if (calls.length > 0) finishReason = 'tool_calls'
        /**
         * Park the task so the next request can finish it.
         *
         * The first call is the one DSH is about to run. `result.conversationId`
         * is the thread the server issued for THIS turn; `uniqueKey` is the key it
         * was opened under. Both are needed to post the result and resume polling.
         *
         * The store key travels INSIDE `upstreamOptions` (`taskSessionKey`), not
         * as a closure variable: this code runs in a helper that the chat handler
         * calls, and the transcript-derived key is only known to the caller.
         */
        const parkKey = (upstreamOptions as { taskSessionKey?: string | undefined }).taskSessionKey
        /**
         * PARK WITH THE KEY THE REQUEST ACTUALLY USED — not the one we passed in.
         *
         * A FRESH task turn is given `uniqueKey: ''` and `runTaskTurn` adopts the
         * key `buildChatBody` minted, returning it back. Parking the EMPTY input
         * instead built message ids like `:device:aid:message:0`, which the server
         * cannot resolve — the result was rejected, the resumed turn came back
         * empty, and DSH reported "completed response with no content".
         */
        const taskState = upstreamOptions.taskState
        const usedKey = result.uniqueKey ?? taskState?.uniqueKey ?? ''
        if (result.toolCalls !== undefined && result.toolCalls.length > 0 && taskState !== undefined && usedKey !== '') {
          trace('shim', 'task suspended — tool handed to DSH', { parkKey, uniqueKey: usedKey, toolCallId: result.toolCalls[0]!.id, sandboxId: result.sandboxId })
          trace('shim', 'park reply id', { replyId: (result.replyMessageId ?? '').slice(0, 12), hasResult: result.replyMessageId !== undefined })
          pendingTasks.set(parkKey, {
            uniqueKey: usedKey,
            conversationId: result.conversationId ?? '',
            accountId: turnCredentials?.accountId,
            nextSeq: result.nextSeq ?? 1,
            toolSeq: result.toolSeq ?? 0,
            // The sandbox the runtime declared. Parking `''` made every result
            // arrive for a sandbox the server could not resolve, and the task
            // agent reported the tool as failed even though the host ran it.
            sandboxId: result.sandboxId ?? '',
            toolCallId: result.toolCalls[0]!.id,
            // SERVER spelling: `read`/`bash` is the DSH name, `Read`/`Bash` the one
            // Doubao must see when the result comes back.
            toolName: result.serverToolName ?? result.toolCalls[0]!.name,
            workspace: taskWorkspaceOf(upstreamOptions),
            streamLastId: 0,
            streamText: result.parkedText ?? '',
            emittedTextLen: result.emittedTextLen ?? (result.parkedText?.length ?? 0),
            // Carried across legs so a cancellation can interrupt the SERVER.
            replyMessageId: result.replyMessageId ?? '',
            stream: result.parkedStream,
            streamState: result.parkedState,
            awaitingToolResult: true,
            at: Date.now(),
          })
          /**
           * 任务 park 后启动 orphan 定时器：只有 DSH 真的不再回来（用户停止）
           * 才中断服务端任务。正常轮次切换会在几秒内带工具结果回来，
           * clearOrphanBreak 会取消这个定时器。
           */
          scheduleOrphanBreak(parkKey)
        } else if (parkKey !== undefined && taskState !== undefined) {
          /**
           * THE TASK FINISHED — drop the parked entry.
           *
           * A completed `agent_finished` leg left its pending record in the map.
           * The NEXT task in the same DSH session then matched the stale record
           * (its transcript still contains the old `role:"tool"` messages), the
           * shim resumed the OLD conversation and returned the OLD answer — the
           * new task never reached Doubao at all. Clearing here makes the next
           * user message start a fresh task.
           */
          pendingTasks.clear(parkKey)
          trace('shim', 'task finished — pending cleared', { parkKey })
        }
      }
      // Generated images have no place on the OpenAI assistant side, so they are
      // appended to the text as Markdown — which is both what the user sees and
      // what lets the Harness fetch the file afterwards.
      const markdown = await imageMarkdownLocal(result.images)
      if (markdown !== '') {
        markFirstToken()
        sendChunk({ choices: [{ index: 0, delta: { content: `\n\n${markdown}` }, finish_reason: null }] })
      }
      sendChunk({ choices: [{ index: 0, delta: {}, finish_reason: finishReason }] })

      const completedAt = Date.now()
      const answerForUsage = [visibleAnswerText, markdown].filter((part) => part !== '').join('\n\n')
      const usage = resolveChatUsage({
        messages: parsed.messages ?? [],
        ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
        ...(accounting.emulatedContractText !== '' ? { emulatedContractText: accounting.emulatedContractText } : {}),
        cachedPrefixMessages: accounting.cachedPrefixMessages,
        answerText: answerForUsage,
        ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
        ...(calls.length > 0 ? { toolCalls: calls } : {}),
      })
      const ttftMs = firstTokenAt === null ? null : Math.max(0, firstTokenAt - chatStartedAt)
      /**
       * The decode window for a task turn spans the WHOLE turn: generation ran
       * across the background tool loop; only its delivery was bursty at the end.
       * Measuring from the final burst's `firstTokenAt` collapsed the window to a
       * few milliseconds and produced readouts like 72,273 tok/s.
       */
      const decodeMs = accounting.isTaskTurn === true
        ? Math.max(0, completedAt - chatStartedAt)
        : firstTokenAt === null ? 0 : Math.max(0, completedAt - firstTokenAt)
      const durationMs = Math.max(0, completedAt - chatStartedAt)
      statsTracker.recordSuccess({
        model: accounting.modelId,
        ...(accounting.sessionKey !== undefined ? { sessionKey: accounting.sessionKey } : {}),
        ...(accounting.dshSessionId !== undefined ? { dshSessionId: accounting.dshSessionId } : {}),
        stream: true,
        continuation: accounting.isContinuationTurn,
        usage,
        ttftMs,
        durationMs,
        decodeMs,
        ...(result.telemetry?.contextWindowUsage !== undefined
          ? { upstreamContextWindow: result.telemetry.contextWindowUsage }
          : {}),
        ...(result.telemetry?.firstPacketCostMs !== undefined
          ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs }
          : {}),
        ...(result.telemetry?.ackCostMs !== undefined
          ? { upstreamAckMs: result.telemetry.ackCostMs }
          : {}),
        now: completedAt,
      })

      if (parsed.stream_options?.include_usage !== false) {
        sendChunk({ choices: [], usage: usage.openai })
      }
      if (!res.writableEnded) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
      void result
    } catch (error) {
      statsTracker.recordFailure({
        model: accounting.modelId,
        durationMs: Math.max(0, Date.now() - chatStartedAt),
      })
      const kind: DoubaoErrorKind = error instanceof DoubaoUpstreamError
        ? classifyDoubaoFailure(error)
        : 'network'
      // A thread the server no longer knows must not be retried forever: drop it
      // so the NEXT turn opens a fresh conversation instead of failing the same
      // way for the next 30 minutes.
      if (kind === 'session_dead') {
        forget()
        revokeSession()
      }
      // The client hung up (Stop button, window closed, Harness shutting down).
      // NOTE: interrupting the SERVER on cancellation is wired to the abort
      // signal below, NOT here. A cancellation frequently settles the request
      // without throwing (the task pump ends normally), so a catch-only hook
      // never ran — observed 2026-12-02: Doubao kept dispatching tools after
      // the user pressed stop and the trace showed no break attempt at all.
      if (lifecycle.clientGone()) return
      // The response has already begun, so the failure can only be reported
      // inside the stream. An error chunk is what pi-ai surfaces to the user.
      sendRaw({
        error: {
          message: (error as Error)?.message ?? 'Doubao upstream failed',
          type: errorCodeFor(kind, isRetryableFailure(error)),
        },
      })
      if (!res.writableEnded && !res.destroyed) {
        res.write('data: [DONE]\n\n')
        res.end()
      }
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    /**
     * Per-request lifecycle diagnostics.
     *
     * A stop in DSH has to reach this process somehow, and which of `close`,
     * `aborted`, or an outright missing event it uses is not documented. These
     * lines record the facts so the next run shows exactly what happens.
     */
    const reqId = randomBytes(4).toString('hex')
    trace('http', 'request start', { reqId, method: req.method, url: (req.url ?? '').slice(0, 60) })
    const sock = req.socket
    for (const ev of ['close', 'end', 'error', 'timeout', 'finish'] as const) {
      sock.on(ev as never, () => { trace('http', 'socket ' + ev, { reqId }) })
    }
    for (const ev of ['error', 'timeout', 'aborted'] as const) {
      res.on(ev as never, () => { trace('http', 'response ' + ev, { reqId }) })
    }
    req.on('aborted', () => { trace('http', 'request aborted', { reqId }) })
    req.on('close', () => { trace('http', 'request close', { reqId, complete: req.complete }) })
    res.on('close', () => { trace('http', 'response close', { reqId, writableEnded: res.writableEnded, destroyed: res.destroyed }) })
    res.on('finish', () => { trace('http', 'response finish', { reqId }) })
    try {
      if (!hostIsLoopback(req.headers.host)) {
        writeOpenAIError(res, 403, 'host_not_allowed', 'Host header must name the loopback interface')
        return
      }
      if (!originIsLoopback(req.headers.origin)) {
        writeOpenAIError(res, 403, 'origin_not_allowed', 'Origin must be a loopback origin')
        return
      }
      if (!bearerOk(req)) {
        writeOpenAIError(res, 401, 'unauthorized', 'missing or invalid Authorization bearer')
        return
      }

      const url = req.url ?? '/'
      if (req.method === 'GET' && (url === '/healthz' || url === '/healthz/')) {
        writeJson(res, 200, { ok: true })
        return
      }

      // Read-only quota view for the plugin UI. Never returns credentials.
      if (req.method === 'GET' && url.startsWith('/quota')) {
        const quota = await fetchQuota({ credentials: resolveCredentials(undefined) })
        const packageWindow = findWindow(quota, 'package')
        const fiveHour = findWindow(quota, 'five_hour')
        const weekly = findWindow(quota, 'weekly')
        writeJson(res, 200, {
          ok: true,
          plan: quota.plan ?? null,
          exhausted: quota.exhausted,
          windows: {
            package: packageWindow
              ? {
                  usedPercent: packageWindow.usedPercent,
                  remainingPercent: packageWindow.remainingPercent,
                  resetsAt: packageWindow.resetsAt,
                  resetsInMs: millisUntilReset(packageWindow),
                }
              : null,
            fiveHour: fiveHour
              ? {
                  usedPercent: fiveHour.usedPercent,
                  remainingPercent: fiveHour.remainingPercent,
                  resetsAt: fiveHour.resetsAt,
                  resetsInMs: millisUntilReset(fiveHour),
                }
              : null,
            weekly: weekly
              ? {
                  usedPercent: weekly.usedPercent,
                  remainingPercent: weekly.remainingPercent,
                  resetsAt: weekly.resetsAt,
                  resetsInMs: millisUntilReset(weekly),
                }
              : null,
          },
          error: quota.error ?? null,
        })
        return
      }

      const isChat = url.startsWith('/v1/chat/completions') || url === '/v1/chat/completions'
      if (!isChat || req.method !== 'POST') {
        writeOpenAIError(res, 404, 'not_found', 'unsupported route')
        return
      }
      if (!isJsonContentType(req)) {
        writeOpenAIError(res, 415, 'unsupported_media_type', 'chat requests must be application/json')
        return
      }

      // pi-ai stamps the DSH session id as `session_id` (session-affinity headers
      // are on in doubao-adapter.ts). Read it BEFORE resolving credentials so the
      // right account is used for this conversation.
      const dshSessionId = headerText(req.headers.session_id)

      const credentials = resolveCredentials(dshSessionId)
      if (!credentials.ok) {
        writeOpenAIError(res, 401, 'session_dead', credentials.reason ?? 'Doubao is not signed in')
        return
      }

      const raw = await readBody(req)
      if (raw === undefined) {
        writeOpenAIError(res, 413, 'payload_too_large', 'request body exceeds the size limit')
        return
      }

      let parsed: InboundChatRequest
      try {
        parsed = JSON.parse(raw.toString('utf8')) as InboundChatRequest
      } catch {
        writeOpenAIError(res, 400, 'invalid_request', 'request body is not valid JSON')
        return
      }

      const imageModel = isImageModel(parsed.model)
      const selectedOptions = requestOptions(parsed)
      /**
       * The DSH SESSION's real working directory, read from the transcript.
       *
       * WHY IT IS RESOLVED HERE. A 「工作任务」 turn must declare a workspace
       * the server can plan against, and the plugin used to declare
       * `process.cwd()` — the DSH HOST's start-up directory. Under the Desktop
       * shell that is the PROFILE folder (`~/.dsh/profiles/desktop`), because
       * the Host is spawned with `cwd` set to the profile. Doubao therefore
       * answered "your workspace is ~/.dsh/profiles/desktop" while the
       * session's actual cwd was a project directory.
       *
       * The Harness contributes the working directory as user context
       * (`Current working directory: …`), so it is already in the transcript —
       * no host change needed. When the transcript carries no such line the
       * value stays undefined and `taskWorkspaceOf` keeps its own fallback.
       */
      const sessionCwd = sessionCwdOf(parsed.messages)
      /**
       * Whether this turn is a 「工作任务」.
       *
       * Read from the SAME options object that goes upstream, not recomputed:
       * `requestOptions` already resolves the model against the live catalog, so
       * a discovered `person-*` model filed under 工作任务 (`mode_id: "3"`, no
       * 「工作任务」 prefix in its name) is correctly counted as a task here.
       */
      const isTaskTurn = selectedOptions.taskMode === true
      /**
       * DSH's own compaction-summarization call (also served by this shim when
       * the configured model is Doubao). Must NOT touch conversation continuity:
       * it would overwrite the work thread's stored id with the summary thread's
       * id, which is exactly the "new session + pasted context" symptom.
       */
      const isCompactionCall = isCompactionSummarization(parsed.messages)
      if (isCompactionCall) {
        trace('shim', 'compaction summarization INTERCEPTED — no Doubao traffic', {
          sessionKey: sessionKeyOf(parsed.messages)?.slice(0, 8),
          stream: parsed.stream === true,
        })
        /**
         * Answer DSH's compaction summarization locally, WITHOUT sending anything
         * to Doubao.
         *
         * A 工作任务 keeps its context on the Doubao server, keyed by
         * conversation_id; the client sends only the user's current sentence. The
         * local transcript DSH wants to summarize is NOT what Doubao sees, so a
         * Doubao-generated checkpoint is useless AND pollutes the Doubao session
         * (measured in capture 2026-12-01: a 1802-char compaction prompt and a
         * 10k-char checkpoint landed in the work conversation).
         *
         * We still return a valid completion so DSH finishes its compaction step
         * cleanly. Any acknowledged, short summary is enough — DSH only stores it
         * locally; nothing here goes back to Doubao.
         */
        const localSummary = [
          '## Primary Request and Intent',
          '- (none) — 本机上下文由豆包服务端按 conversation_id 维护；客户端不发送历史。',
          '## Key Technical Concepts',
          '- Doubao 工作任务：工具调用与 SSE 文本经 DSH 转发；上下文在豆包云端。',
          '## Files and Code',
          '- (none)',
          '## Errors and Fixes',
          '- (none)',
          '## Pending Jobs',
          '- (none)',
          '## Current Work',
          '- (none)',
          '## Next Step',
          '- 继续当前豆包工作任务。',
          '## Critical Context',
          '- 该请求为 DSH 本地压缩，已在插件侧拦截，未发送给豆包。',
        ].join('\n')
        const summaryId = `doubao-compact-${randomBytes(8).toString('hex')}`
        const summaryModel = typeof parsed.model === 'string'
          ? (parsed.model.includes('/') ? parsed.model.slice(parsed.model.lastIndexOf('/') + 1) : parsed.model)
          : 'doubao'
        if (parsed.stream !== false) {
          // OpenAI SSE: one content chunk + finish chunk + [DONE].
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          })
          const created = Math.floor(Date.now() / 1000)
          const chunk = (choices: unknown[], usage?: unknown): void => {
            res.write(`data: ${JSON.stringify({
              id: summaryId,
              object: 'chat.completion.chunk',
              created,
              model: summaryModel,
              choices,
              ...(usage !== undefined ? { usage } : {}),
            })}\n\n`)
          }
          chunk([{ index: 0, delta: { role: 'assistant', content: localSummary }, finish_reason: null }])
          const usage = resolveChatUsage({
            messages: parsed.messages ?? [],
            ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
            answerText: localSummary,
          })
          chunk([], usage.openai)
          chunk([{ index: 0, delta: {}, finish_reason: 'stop' }])
          res.write('data: [DONE]\n\n')
          res.end()
        } else {
          // Non-streaming OpenAI completion.
          const usage = resolveChatUsage({
            messages: parsed.messages ?? [],
            ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
            answerText: localSummary,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({
            id: summaryId,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: summaryModel,
            choices: [{ index: 0, message: { role: 'assistant', content: localSummary }, finish_reason: 'stop' }],
            usage: usage.openai,
          }))
        }
        return
      }

      /**
       * Answer DSH's session-title generation with the name Doubao already has.
       *
       * DSH titles a session ~1s AFTER the work request, when the Doubao
       * conversation id already exists in our store. Forward the title request
       * to Doubao WITH that id (continueConversation) so it reuses the SAME
       * conversation — Doubao generates a concise title and NO second session
       * is created. Only when no id is available do we fall back to a local
       * answer from the embedded user message.
       */
      if (isTitleGeneration(parsed.messages)) {
        const embeddedUser = titleFromGenerationRequest(parsed.messages)
        const withPrefix = (title: string): string => {
          const cfg = options.titlePrefix?.()
          if (cfg === undefined || !cfg.enabled || cfg.prefix.trim() === '') return title
          const p = cfg.prefix.trim()
          return title.startsWith(p) ? title : `${p}${title}`
        }
        // `remember()` stores the thread under `sid:<dshSessionId>` when the
        // host sends a session id (the normal case), NOT under the transcript
        // hash. Use the SAME continuityKey here, or the lookup always misses —
        // which is exactly why the title never came from Doubao.
        const titleContinuityKey = dshSessionId !== undefined
          ? `sid:${dshSessionId}`
          : (embeddedUser === undefined
            ? sessionKeyOf(parsed.messages)
            : sessionKeyOf([{ role: 'user', content: embeddedUser }]))
        /**
         * Answer IMMEDIATELY with a local title (condensed user message), then
         * correct it in the background once Doubao has generated its own
         * conversation name. DSH supports a second `session/title` event via
         * `remote.session.rename`, so the title is not one-shot.
         */
        const titleText = embeddedUser === undefined ? undefined : withPrefix(condenseTitle(embeddedUser))
        if (
          titleContinuityKey !== undefined
          && dshSessionId !== undefined
          && options.renameSession !== undefined
        ) {
          void (async () => {
            const convPollDeadline = Date.now() + 30_000
            let convId = sessions.get(titleContinuityKey)?.conversationId
            while ((convId === undefined || convId === '') && Date.now() < convPollDeadline) {
              await new Promise((resolve) => setTimeout(resolve, 300))
              convId = sessions.get(titleContinuityKey)?.conversationId
            }
            if (convId === undefined || convId === '') return
            // Doubao replaces "新对话" with a concise name asynchronously —
            // this can take tens of seconds. Poll while it is still generic.
            const namePollDeadline = Date.now() + 60_000
            let name = await fetchConversationName(credentials, convId)
            while (
              (name === undefined || name === '' || /^新对话$|^new chat$/i.test(name))
              && Date.now() < namePollDeadline
            ) {
              await new Promise((resolve) => setTimeout(resolve, 1_000))
              name = await fetchConversationName(credentials, convId)
            }
            if (name === undefined || name === '' || /^新对话$|^new chat$/i.test(name)) return
            const prefixedName = withPrefix(name)
            const landed = await options.renameSession!(dshSessionId, prefixedName)
            trace('shim', 'session title corrected from Doubao', {
              from: titleText?.slice(0, 20) ?? '(none)',
              to: name.slice(0, 30),
              landed,
            })
          })().catch(() => {})
        }
        if (titleText !== undefined && titleText !== '') {
          trace('shim', 'session title answered locally', {
            name: titleText.slice(0, 30),
            correctionScheduled: dshSessionId !== undefined && options.renameSession !== undefined,
          })
          const titleId = `doubao-title-${randomBytes(8).toString('hex')}`
            const titleModel = typeof parsed.model === 'string'
              ? (parsed.model.includes('/') ? parsed.model.slice(parsed.model.lastIndexOf('/') + 1) : parsed.model)
              : 'doubao'
            if (parsed.stream !== false) {
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive',
              })
              const created = Math.floor(Date.now() / 1000)
              const chunk = (choices: unknown[], usage?: unknown): void => {
                res.write(`data: ${JSON.stringify({
                  id: titleId, object: 'chat.completion.chunk', created,
                  model: titleModel, choices, ...(usage !== undefined ? { usage } : {}),
                })}\n\n`)
              }
              chunk([{ index: 0, delta: { role: 'assistant', content: titleText }, finish_reason: null }])
              const usage = resolveChatUsage({
                messages: parsed.messages ?? [],
                ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
                answerText: titleText,
              })
              chunk([], usage.openai)
              chunk([{ index: 0, delta: {}, finish_reason: 'stop' }])
              res.write('data: [DONE]\n\n')
              res.end()
            } else {
              const usage = resolveChatUsage({
                messages: parsed.messages ?? [],
                ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
                answerText: titleText,
              })
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
              res.end(JSON.stringify({
                id: titleId, object: 'chat.completion', created: Math.floor(Date.now() / 1000),
                model: titleModel,
                choices: [{ index: 0, message: { role: 'assistant', content: titleText }, finish_reason: 'stop' }],
                usage: usage.openai,
              }))
            }
            return
          }
        trace('shim', 'session title — no name available, falling back')
      }

      /**
       * `dshSessionId` is resolved near the top of the chat handler (before
       * credentials) so the per-session account binding is honoured. It is the
       * ONLY signal that can tell a forked child apart from its parent: both
       * carry the same opening message, so the transcript hash cannot.
       */

      /**
       * 「分支」 — give a forked DSH session its own Doubao conversation.
       *
       * A fork's child is server-side identical to "the parent, one turn later",
       * so without this it would append its first turn to the PARENT's thread
       * (see `doubao-branch.ts`). The sessions hook records the fork; this is
       * where it is consumed, once, on the child's first real turn.
       *
       * ENABLE RULE: the hook only records a fork when the parent ran on this
       * plugin (`branchGate`), and `branchableFor` additionally requires the
       * parent's conversation to be in our registry — i.e. 「上个会话是豆包插件
       * 发出」. Everything else keeps the ordinary new-conversation path.
       *
       * FAILURE IS SAFE: any error (no fork point, endpoint refused, network)
       * drops the pending fork and lets the turn continue as a fresh
       * conversation — the exact behaviour before this feature existed.
       */
      let branch: { conversationId: string; from: number; delta: Array<{ role?: string; content?: unknown }> } | undefined
      // NOTE: no `!browserRelayEnabled()` guard here. A fork child MUST continue
      // a specific server-side conversation; browser relay navigates to a fresh
      // chat page each turn and cannot do that. The upstream relay decision is
      // disabled for pending forks (see doubao-upstream.ts), so by the time a
      // fork child arrives here it is on the Node path.
      if (!isCompactionCall && !imageModel && dshSessionId !== undefined) {
        const candidate = branches.branchableFor(dshSessionId)
        if (candidate !== undefined) {
          const plan = planBranchTurn(candidate.fork, parsed.messages)
          if (plan === undefined) {
            trace('shim', 'branch skipped — no delta to send', {
              parent: candidate.fork.parentSessionId.slice(0, 10),
              inherited: candidate.fork.inheritedMessages,
            })
            branches.consumeFork(dshSessionId)
          } else if (candidate.fork.branchConversationId !== undefined && candidate.fork.branchConversationId !== '') {
            // The hook already created the Doubao branch at fork time (so it
            // appeared in the client the instant the user clicked 「分支」).
            // Continue it directly — do NOT create a second branch.
            branch = {
              conversationId: candidate.fork.branchConversationId,
              from: plan.from,
              delta: plan.delta,
            }
            branches.consumeFork(dshSessionId)
            trace('shim', 'branch reused — child continues the eagerly created branch', {
              parent: candidate.fork.parentSessionId.slice(0, 10),
              branch: candidate.fork.branchConversationId.slice(0, 10),
              inherited: plan.from,
              delta: plan.delta.length,
            })
          } else {
            // Older fork records (no eager branch): create it now, on first
            // turn. Keeps compatibility with forks armed before this upgrade.
            const recorded = candidate.fork.sourceMessageId !== ''
              ? candidate.fork.sourceMessageId
              : selectBranchSource(candidate.parent.turns, candidate.fork.inheritedMessages)?.replyMessageId
            const sourceMessageId = recorded !== undefined && recorded !== ''
              ? recorded
              : (await fetchConversationTail(credentials, candidate.fork.sourceConversationId)).lastMessageId
            if (sourceMessageId === undefined || sourceMessageId === '') {
              trace('shim', 'branch skipped — no usable fork point', {
                parent: candidate.fork.parentSessionId.slice(0, 10),
                inherited: candidate.fork.inheritedMessages,
              })
              branches.consumeFork(dshSessionId)
            } else {
              const created = await createBranchConversationDetailed(credentials, {
                sourceConversationId: candidate.fork.sourceConversationId,
                sourceMessageId,
                modelItemKey: selectedOptions.modelKey ?? findDoubaoModel(parsed.model).id,
                modeId: modeIdOf(selectedOptions),
                botId: DEFAULT_BOT_ID,
              })
              // One attempt per fork: a rejected create retried on every later
              // turn would keep forking the parent's thread for no benefit.
              branches.consumeFork(dshSessionId)
              if (created.ok && created.conversationId !== undefined) {
                branch = { conversationId: created.conversationId, from: plan.from, delta: plan.delta }
                trace('shim', 'branch created — child continues its own thread', {
                  parent: candidate.fork.parentSessionId.slice(0, 10),
                  sourceMessageId,
                  branch: created.conversationId.slice(0, 10),
                  inherited: plan.from,
                  delta: plan.delta.length,
                })
              } else {
                trace('shim', 'branch create failed — fresh conversation', {
                  status: created.statusCode,
                  error: created.error,
                })
              }
            }
          }
        }
      }

      // Refuse before spending quota when the account has no headroom.
      const quota = await fetchQuota({ credentials })
      if (quota.exhausted) {
        writeOpenAIError(res, 429, 'quota_exhausted',
          '豆包额度已用尽。请等待额度窗口重置，或在豆包客户端中查看额度状态。')
        return
      }

      // ---- conversation continuity ------------------------------------
      //
      // The Harness sends the WHOLE transcript each turn, so the delta is what
      // this turn adds. A continuation sends only that delta plus the id the
      // server issued last time; anything uncertain starts a new conversation,
      // which is the previous behaviour and never worse.
      const sessionKey = sessionKeyOf(parsed.messages)
      /**
       * Is this request the RESULT of a tool the host just ran for a task?
       *
       * The cycle works like this: a task turn hands a `tool_call` to DSH as an
       * ordinary `tool_calls` item and stops; DSH executes it and re-enters with
       * a `role: "tool"` message; THIS block posts that result upstream out of
       * band and runs the next leg. Without it the shim would try to start a new
       * chat, and the suspended task would be orphaned.
       */
      const pending = pendingTasks.get(sessionKey)
      // DSH 带着工具结果回来了 —— 任务还活着，取消可能误中断服务端的 orphan 定时器。
      if (pending !== undefined) clearOrphanBreak(sessionKey)
      trace('shim', 'request arrived', {
        isTaskTurn,
        hasPending: pending !== undefined,
        pendingTool: pending?.toolName,
        messages: (parsed.messages ?? []).length,
        stream: parsed.stream === true,
        // Ground truth for "why did X not map": the tools DSH actually sent on
        // THIS request, count plus the shell/photo names the dispatcher needs.
        tools: (parsed.tools ?? []).length,
        toolHasPwsh: (parsed.tools ?? []).some((tool) => tool?.function?.name === 'pwsh'),
        toolHasRead: (parsed.tools ?? []).some((tool) => tool?.function?.name === 'read'),
      })
      /**
       * A STALE PENDING MUST NOT HIJACK A NEW USER TURN.
       *
       * The resume path triggers when the transcript's last REAL message is a
       * tool result. A finished task leaves its `role:"tool"` messages in the
       * transcript forever, so the next user message arrived with
       * `hasPending: true` + an old tool message still last-but-one, resumed the
       * DEAD conversation, and the host saw the previous task's answer again
       * while the new task never reached Doubao.
       *
       * The Harness appends injected `user` context (runtime-context,
       * time-context, skill-catalog) to EVERY request — including tool-result
       * continuations — so the RAW last message is `user` in both cases and an
       * earlier version of this check dropped a LIVE pending mid-task (observed:
       * a suspended Glob lost its parked stream and a fresh conversation was
       * opened). Walk back over injected blocks and judge the last REAL
       * message: `tool` → continuation; `user` → new turn, drop the pending.
       */
      const messages = parsed.messages ?? []
      const lastReal = (() => {
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const message = messages[i]
          if (isInjectedUserMessage(message)) continue
          return message
        }
        return undefined
      })()
      const isFreshUserTurn = lastReal?.role === 'user'
      // A summarization call shares the work session's key but has nothing to do
      // with a suspended tool — never let it resume or clear a live pending.
      if (isCompactionCall) {
        trace('shim', 'compaction summarization — pending untouched', { hasPending: pending !== undefined })
      }
      if (pending !== undefined && isFreshUserTurn && !isCompactionCall) {
        trace('shim', 'stale pending dropped — new user turn', { pendingTool: pending.toolName, parkedAt: pending.at })
        pendingTasks.clear(sessionKey)
      }
      const livePending = isCompactionCall || isFreshUserTurn ? undefined : pendingTasks.get(sessionKey)
      const toolResultMessage = livePending === undefined
        ? undefined
        : [...messages].reverse().find((message) => message?.role === 'tool')
      let resumedTask = false
      if (livePending !== undefined && toolResultMessage !== undefined) {
        const text = flattenContent(toolResultMessage.content)
        /**
         * REPORT THE NAME THE SERVER ISSUED — never the host's spelling.
         *
         * A task's `tool_call` arrives with Doubao's own tool name (`Read`,
         * `Bash`), which `taskToolCallToDshCall` maps onto whatever the DSH profile
         * declares (`read`, `bash`, …). The `role: "tool"` message coming back
         * carries the HOST's name, and it may be absent entirely. Echoing that
         * upstream makes the result answer a tool the agent never called: the
         * dispatch stays open, the client shows 「工具调用不通」, and the answer
         * describes a failure that never happened.
         *
         * `pending.toolName` is the captured server name, so it is the one to send.
         */
        const reported = await submitTaskToolResult(
          credentials,
          {
            uniqueKey: livePending.uniqueKey,
            // The seq the TOOL was dispatched on. Not `nextSeq - 1`: bookkeeping
            // `cmd_call`s are interleaved with tool dispatches, so the two diverge
            // and the wrong id is answered 710010702.
            msgSeq: livePending.toolSeq,
            sandboxId: livePending.sandboxId,
            toolCallId: livePending.toolCallId,
            toolName: livePending.toolName,
            text,
            isError: false,
          },
        )
        trace('shim', 'tool result posted', { ok: reported.ok, detail: reported.detail, toolName: livePending.toolName, msgSeq: livePending.toolSeq, textLen: text.length })
        if (!reported.ok) {
          /**
           * FAIL THE TURN — do NOT start a fresh one.
           *
           * Dropping the entry and falling through opened a NEW task while the
           * old one was still alive upstream, and the server redispatched the same
           * tool into that new turn: the observed loop of eight identical `write`
           * calls. Surfacing the error stops it and tells the user what happened.
           */
          pendingTasks.clear(sessionKey)
          writeOpenAIError(res, 502, 'TASK_TOOL_RESULT_REJECTED',
            `豆包拒绝了工具执行结果，任务已中止：${reported.detail}`)
          return
        }
        resumedTask = true
      }
      /**
       * A compaction-summarization call must NEVER read or write conversation
       * continuity. Reading would append the summarize thread to the work
       * thread; writing would replace the work thread's id with the summary's —
       * both produce the "new session + pasted context" symptom downstream.
       */
      /**
       * The key this session's continuity is stored under.
       *
       * The DSH session id when the host provides one, the transcript opening
       * otherwise. WHY: a FORK's child shares its parent's opening message, so a
       * transcript-keyed store cannot hold both threads — one would overwrite
       * the other, and the parent's next turn would land in the child's
       * conversation (or vice versa). The session id is the only identifier that
       * differs by construction.
       *
       * The legacy transcript key is still READ as a fallback (once) so an
       * existing long-lived thread is not restarted by the upgrade; the next
       * successful turn writes the session-id key.
       */
      const continuityKey = dshSessionId !== undefined ? `sid:${dshSessionId}` : sessionKey
      /**
       * A branch's first turn must NOT read the parent's stored thread: the
       * whole point is that this session now owns a different conversation.
       *
       * A FRESH USER TURN must not read ANY stored thread either. MEASURED
       *（2026-12-03，长任务日志）：连续两次独立的 8 步任务（不同 prompt、
       * 不同标记、不同 session_id），第二次却从"第 5 步"开始执行、并汇报
       * 第一次的旧标记 —— 根因就是这里：`sessions.get(continuityKey) ??
       * sessions.get(sessionKey)` 的第二个分支用 prompt 推导的 sessionKey
       * 命中了上一次任务的 conversationId，把新任务续接到了旧会话。
       *
       * 规则：
       *   - compaction / branch：不读旧 thread（原有逻辑）
       *   - 新 user 回合（`isFreshUserTurn`）：不读旧 thread（本修复）
       *   - 有 dshSessionId：只查 `sid:` key，不再用 sessionKey 兜底 ——
       *     兜底会让不同 session 因相似 prompt 串到一起
       *   - 其它（tool 结果续接）：按原逻辑读，保证一轮任务内 tool 循环不断
       */
      const known = isCompactionCall || branch !== undefined
        ? undefined
        // 有 session_id：只查 `sid:` key，绝不用 prompt 推导的 sessionKey 兜底 ——
        // 不同会话的相似 prompt 会算出同一个 key，兜底会把新任务续接到旧会话，
        // 表现为跨任务串上下文（旧标记/旧步骤/提前 stop）。实测见长任务日志。
        // 无 session_id：保留原有行为（含 prompt-key 兜底），兼容不给 session_id
        // 的调用方（如 adapter 内建的多轮 usage 统计）。
        : (dshSessionId !== undefined
          ? sessions.get(continuityKey)
          : sessions.get(sessionKey))
      // Image turns run standalone under `imageGen`; reusing a prior text or task
      // conversationId carries old mode/refusal context and causes text replies.
      // The browser relay opens a fresh official conversation per turn, so it
      // always needs the full transcript rather than a server-side delta.
      /**
       * `continuing` decides whether to send only the transcript DELTA to a
       * known upstream thread instead of the full history.
       *
       * The relay exclusion existed because relay turns open a fresh official
       * conversation each time and need the whole transcript. BUT a TASK turn
       * never goes through the relay — it always uses the direct task path —
       * so applying the relay exclusion to it is wrong: with relay enabled,
       * `continuing` is forced false for every task leg, delta is always empty,
       * and each leg re-sends the FULL growing transcript. MEASURED 2026-12-03
       * (`[plan] continuing=false deltaLen=0 sending=3/5/7/…`): the model saw
       * every earlier tool result repeated each round, lost track of the step
       * count, and stopped early at 6/8 steps.
       *
       * Fix: task turns ignore the relay switch for this decision.
       */
      const continuing = !isCompactionCall
        && (isTaskTurn || !browserRelayEnabled())
        && !imageModel
        && isContinuation(parsed.messages, known)
      /**
       * What to send.
       *
       * `+1` accounts for the ASSISTANT reply this turn will add to the thread:
       * the server stores both sides, while the inbound transcript we remember
       * ends at the user message. Without it the next turn would resend last
       * turn's answer as if it were new input.
       */
      const delta = continuing ? continuationDelta(parsed.messages ?? [], known) : []
      // A transcript that grew by only an assistant message leaves nothing to
      // send; fall back to the full prompt rather than 400-ing the request.
      const useDelta = delta.length > 0
      /**
       * TASK TURNS REUSE THE CONVERSATION ON KEY MATCH ALONE.
       *
       * The chat path requires the transcript to be strictly longer than the
       * remembered count — a guard against re-runs. That guard misfires after a
       * host restart: DSH rebuilds the transcript and its length can come back
       * SHORTER than the stored count (observed 64 vs 69), so the task opened a
       * brand-new conversation instead of the thread it was using.
       *
       * A task turn sends only the user's sentence (the transcript is not the
       * payload), so the delta bookkeeping does not apply. What matters is: the
       * session key matched (same opening message) and a conversation id is
       * stored — that IS the same thread.
       */
      const taskContinuing = !isCompactionCall && isTaskTurn && known !== undefined && known.conversationId !== ''
      /**
       * A branch is a continuation — of the NEW thread, by exactly the messages
       * this turn adds. `known` is undefined here on purpose, so the ordinary
       * guards below cannot select the parent's conversation.
       */
      const isContinuationTurn = branch !== undefined || (continuing && useDelta) || taskContinuing
      const outgoing = branch !== undefined
        ? branch.delta
        : useDelta ? delta : (parsed.messages ?? [])
      // The tool contract is appended to the prompt, so it has to be known before
      // the transcript is fitted under the byte ceiling.
      //
      // A 「工作任务」 TURN MUST NEVER GET THIS CONTRACT.
      //
      // `buildToolContract` exists because the plain chat endpoint ignores an
      // OpenAI `tools` array, so the tools are described in prose and the answer
      // comes back as a ```doubao-tool fence that `parseToolCalls` reads. A task
      // turn is the OPPOSITE protocol: the server runs its own agent loop and
      // sends real `tool_call` frames down `tool_local`, which this plugin now
      // executes and reports (`doubao-task-tools.ts`).
      //
      // Appending the fence contract to a task turn made the agent answer in
      // PROSE — a fake tool call in the message body — instead of asking the
      // server to dispatch a tool. The visible symptom was exactly the reported
      // one: every tool round trip showed up as a chat message in the Doubao
      // conversation, and `upload_tool_call_result` was never called.
      const emulate = !imageModel && !isTaskTurn && emulationOn() && (parsed.tools?.length ?? 0) > 0
      const emulatedContractText = emulate ? buildToolContract(parsed.tools ?? []) : ''
      // Hard backstop: compaction reasons in tokens against the declared window,
      // but Doubao rejects on request BYTES — and the contract is invisible to
      // the token meter. Trim the oldest turns here rather than let the turn fail.
      const fitted = imageModel
        ? { messages: outgoing, dropped: 0, truncated: false }
        : fitPromptToByteBudget(outgoing, emulatedContractText)
      if (fitted.dropped > 0 || fitted.truncated) {
        // Never silent: a dropped prefix changes what the model can see.
        process.stderr.write(
          `[fit] dropped=${fitted.dropped} truncated=${fitted.truncated} `
            + `kept=${fitted.messages.length} contract=${Buffer.byteLength(emulatedContractText, 'utf8')}B\n`,
        )
      }
      // IMAGEGEN_SLIM_PROMPT: 生图模型只该看到用户那句描述。
      // 完整上下文（系统提示、工具清单、MCP、技能、历史）会让它先分析"该用哪个工具"，
      // 实测白等 1 分 54 秒才出图。这里只取最后一条 user 消息。
      const promptBody = imageModel
        ? buildImagePrompt(parsed.messages ?? [], fitted.messages)
        : buildPrompt(fitted.messages)
      /**
       * A 「工作任务」 SENDS THE USER'S OWN WORDS — nothing else.
       *
       * WHY THIS IS SEPARATE FROM `buildPrompt`. The chat path must flatten the
       * whole transcript into one `text_block`, because Doubao's chat endpoint
       * takes a single user message and has nowhere else to put history. A TASK
       * turn is the opposite: it has a structured envelope for everything that is
       * not the user's sentence —
       *
       *   general_task_param.task_input_json  → agents_md, project_context,
       *                                          localConnectors, home_dir
       *   client_option.agent_workspace       → skills, workspace roots
       *   client_option.shared_folder_path    → the folders it may read
       *
       * Verified against the real client (capture 2026-11-25): `messages` is ONE
       * entry whose `text_block.text` is exactly the 13 characters the user typed
       * — 「看下当前工作路径和电脑配置」. No preamble, no skill catalogue, no tool
       * list. Flattening the transcript into it made the task agent treat DSH's
       * own system prompt and history as something the user had said, which is
       * both wrong and visible in the Doubao client's message box.
       */
      const taskUserText = isTaskTurn
        ? (buildImagePrompt(parsed.messages ?? [], fitted.messages) || promptBody)
        : promptBody
      const effectivePromptBody = isTaskTurn ? taskUserText : promptBody
      if (!promptBody) {
        writeOpenAIError(res, 400, 'invalid_request', 'no usable message content')
        return
      }
      /**
       * Tool emulation: the declared tools become part of the PROMPT, because
       * Doubao ignores the real `tools` field outright (measured — it answered
       * with its own server-side search skill instead). Never append tool schemas
       * to image-generation prompts, or Doubao replies in text instead of drawing.
       */
      const prompt = emulate
        ? `${effectivePromptBody}${emulatedContractText}`
        : effectivePromptBody
      // Diagnosis for "why did it answer something unrelated": the prompt is the
      // only thing we control, so being able to see exactly what went upstream is
      // the difference between debugging and guessing.
      if (process.env.DSH_DOUBAO_DEBUG_PROMPT === '1') {
        const raw = JSON.stringify((parsed.messages ?? []).map((m) => ({
          r: m.role,
          t: flattenContent(m.content).slice(0, 200),
        })))
        const line = `[prompt] model=${String(parsed.model)} chars=${prompt.length} `
          + `tools=${parsed.tools?.length ?? 0} emulate=${emulate} msgs=${(parsed.messages ?? []).length}\n`
          + `RAW=${raw}\n${prompt.slice(0, 2000)}\n---\n`
        process.stderr.write(line)
        try {
          appendFileSync(join(homedir(), '.dsh', 'doubao-prompt.log'), line)
        } catch {
          /* diagnostics must never break the request */
        }
      }
      // ---- cancellation & liveness -------------------------------------
      //
      // Both chat paths share this: an abort reaches the upstream socket, and
      // a stream that stops sending is given up on instead of held forever.
      const { signal, onActivity, clientGone } = createRequestLifecycle(res, {
        // task 轮次共享 keep-alive socket：res.close/socket.close 不代表取消。
        // 取消只由 req.aborted（下面）与 park 后的 orphan timer 负责。
        ignoreTransportClose: isTaskTurn,
        /**
         * The socket closed while a task was suspended: the user stopped it.
         *
         * Interrupt the SERVER from the PENDING record, not from this
         * request: a stopped task turn has already returned its tool_calls,
         * so this call holds no live reply handle. The suspended entry does.
         */
        onCancel: () => {
          /**
           * 只有"响应还没写完就断开"才会走到这里（onSocketClose 已过滤
           * writableEnded=true 的正常轮次结束）。两种中断源：
           *   - 首轮/中途用户停止：这个请求还没返回 tool_calls，liveReplies
           *     里有从 SSE_ACK 学来的 reply id，用它中断服务端。
           *   - 轮次之间的用户停止：park 后的 orphan timer 负责。
           */
          trace('shim', 'CANCEL-PROBE', {
            hasPending: pendingTasks.get(sessionKey) !== undefined,
            hasLive: liveReplies.has(sessionKey ?? ''),
            writableEnded: res.writableEnded,
            destroyed: res.destroyed,
            socketDestroyed: res.socket?.destroyed === true,
          })
          const key = sessionKey ?? ''
          const suspended = pendingTasks.get(sessionKey) ?? liveReplies.get(key)
          if (suspended === undefined) return
          if (suspended.replyMessageId === '' || suspended.conversationId === '') return
          trace('shim', 'cancel in-flight — breaking server reply', {
            conv: suspended.conversationId.slice(0, 10),
            reply: suspended.replyMessageId.slice(0, 12),
          })
          void breakStreamMessage(credentials, {
            conversationId: suspended.conversationId,
            replyMessageId: suspended.replyMessageId,
          }).then((ok) => { trace('shim', 'in-flight break result', { ok }) })
        },
      })

      const upstreamOptions = {
        ...selectedOptions,
        credentials,
        /**
         * The DSH session's real cwd — the workspace a task turn declares.
         *
         * `taskWorkspaceOf` prefers this over `process.cwd()` (the Host's
         * start-up directory, which is the PROFILE folder under the Desktop
         * shell) and over the `DSH_DOUBAO_WORKSPACE` override. When the
         * transcript carries no `Current working directory:` line the field is
         * absent and the old fallback order applies unchanged.
         */
        ...sessionCwd === undefined ? {} : { workspace: sessionCwd },
        // Cancellation has to reach the socket, not just our side: without it
        // the upstream turn keeps running to completion after everyone left.
        signal,
        // 「工作任务」 turns dispatch their local workspace commands through the
        // tool_local responder, which can only bridge an operation onto a tool
        // this request DECLARED. Without this the bridge sees an empty list and
        // every task-mode file operation has to be refused.
        ...parsed.tools === undefined ? {} : { declaredTools: parsed.tools },
        ...branch !== undefined
          ? {
              conversationId: branch.conversationId,
              continueConversation: true,
              // A fork child must stay on the Node path: browser relay opens a
              // fresh chat page and would silently ignore this conversation id.
              forceNode: true,
            }
          : isContinuationTurn && known !== undefined
            ? { conversationId: known.conversationId, continueConversation: true }
            : {},
        /**
         * Continue a suspended task, or start one.
         *
         * Present whenever this request either (a) just posted a tool result for
         * a pending task, or (b) is a task turn that has no entry yet. In both
         * cases `runTaskTurn` runs ONE leg of the cycle and returns either the
         * next tools for DSH or the final answer.
         */
        ...isTaskTurn
          ? {
              // `livePending` (not the raw map entry): a fresh user turn must not
              // resume a finished task's conversation — that hijack returned the
              // PREVIOUS task's answer and never sent the new one upstream.
              taskState: livePending !== undefined && resumedTask
                ? {
                    uniqueKey: livePending.uniqueKey,
                    startSeq: livePending.nextSeq,
                    resume: true,
                    // REATTACH to the turn that is already running. Its stream still
                    // holds the answer that is being written; opening a new turn
                    // instead redispatched tools and lost the text.
                    ...(livePending.stream !== undefined ? { parkedStream: livePending.stream } : {}),
                    ...(livePending.streamText !== '' ? { parkedText: livePending.streamText } : {}),
                    ...(livePending.streamState !== undefined ? { parkedState: livePending.streamState } : {}),
                    emittedTextLen: livePending.emittedTextLen,
                    replyMessageId: livePending.replyMessageId,
                    ...(livePending.conversationId !== '' ? { conversationId: livePending.conversationId } : {}),
                  }
                : { uniqueKey: '', startSeq: 0 },
              // The store key rides along because the code that PARKS a finished
              // task leg lives in a helper that cannot see `sessionKey`.
              ...(sessionKey === undefined ? {} : { taskSessionKey: sessionKey }),
            }
          : {},
        /**
         * Record the reply handle the moment the stream reveals it, so a
         * stop that lands before this turn returns can still interrupt the
         * server.
         */
        onReplyId: (replyId: string) => {
          const key = sessionKey ?? ''
          if (key === '' || replyId === '') return
          liveReplies.set(key, { conversationId: known?.conversationId ?? '', replyMessageId: replyId })
        },
      }
      /** Record the thread id the server handed back, for the next turn. */
      const remember = (
        conversationId: string | undefined,
        result?: { messageId?: string | undefined; replyMessageId?: string | undefined },
      ): void => {
        // A summarization call runs on the SAME session key as the work chat.
        // Recording its thread id would hijack the next work turn onto the
        // summary thread — the exact "new session / pasted context" symptom.
        if (isCompactionCall) return
        // The account can only be chosen at conversation creation. Once a real
        // turn succeeds on this session, lock its binding so the UI stops
        // offering a switch (the upstream thread now belongs to that account).
        if (dshSessionId !== undefined && sessionAccount(dshSessionId) !== undefined) {
          lockSessionAccount(dshSessionId)
        }
        if (!imageModel && conversationId !== undefined) {
          sessions.remember(continuityKey, conversationId, (parsed.messages?.length ?? 0) + 1)
          /**
           * The branch registry needs the SAME handles the server assigned:
           * `question_id` names the user's message and `chat_id` the reply, and
           * a later fork of THIS session must point `source_message_id` at one
           * of them. Recorded per turn, bounded by `BRANCH_TURN_HISTORY`.
           */
          branches.rememberTurn(dshSessionId, conversationId, (parsed.messages?.length ?? 0) + 1, {
            userMessageId: result?.messageId,
            replyMessageId: result?.replyMessageId,
          })
        }
      }
      // Diagnosis without a debugger: which path this turn took, how much text
      // went upstream, and whether a thread id was reused. Never logs content.
      if (process.env.DSH_DOUBAO_DEBUG_PLAN === '1') {
        process.stderr.write(
          `[plan] continuation=${isContinuationTurn} ` +
          `messages=${parsed.messages?.length ?? 0} ` +
          `sending=${outgoing.length} chars=${prompt.length} ` +
          `conversation=${isContinuationTurn ? known?.conversationId ?? '(unknown)' : '(new)'}\n`,
        )
      }

      // What we actually sent upstream: the inbound id run through the
      // catalog, so an unknown id degrades to the default instead of being
      // echoed back as if it had been honoured. The provider prefix is stripped
      // first — `findDoubaoModel('doubao/5')` would otherwise treat `doubao/5` as
      // a freshly discovered model key and forward it upstream verbatim.
      const sent = findDoubaoModel(
        parsed.model === undefined
          ? undefined
          : (parsed.model.includes('/') ? parsed.model.slice(parsed.model.lastIndexOf('/') + 1) : parsed.model),
      )
      const cachedPrefixMessages = branch !== undefined
        ? branch.from
        : isContinuationTurn && known !== undefined ? known.messageCount : 0

      if (parsed.stream === false) {
        const chatStartedAt = Date.now()
        let result
        try {
          result = await chat(prompt, upstreamOptions)
        } catch (error) {
          statsTracker.recordFailure({
            model: sent.id,
            durationMs: Math.max(0, Date.now() - chatStartedAt),
          })
          // Same relabel as the streaming path: an oversized body is the
          // host's cue to compact, not an upstream parameter error.
          throw overflowIfOversized(error, prompt)
        }
        const completedAt = Date.now()
        remember(result.conversationId, result)
        /**
         * Same contract as the streaming path — including TASK turns.
         *
         * `emulate` governs the PROMPT-LEVEL fallback only (a ```doubao-tool fence
         * the model is asked to write). A 「工作任务」 turn's tools come from the
         * server as real `tool_call` frames, already converted to DSH calls, so
         * gating them on `emulate` dropped exactly what the task path produced and
         * the host saw an empty answer.
         */
        const serverCalls = result.toolCalls ?? []
        const emulated = emulate || serverCalls.length > 0
          ? (() => {
              const parsedCalls = emulate
                ? parseToolCalls(result.text, parsed.tools ?? [])
                : { calls: [] as EmulatedToolCall[], text: result.text, rejectedCalls: false }
              return { calls: [...parsedCalls.calls, ...serverCalls], text: parsedCalls.text }
            })()
          : { calls: [] as EmulatedToolCall[], text: result.text }
        const nonStreamTaskState = upstreamOptions.taskState
        // Same rule as the streaming path: park the key the turn ACTUALLY used,
        // which is the one `runTaskTurn` returned for a fresh turn.
        const nonStreamKey = result.uniqueKey ?? nonStreamTaskState?.uniqueKey ?? ''
        if (serverCalls.length > 0 && nonStreamTaskState !== undefined && nonStreamKey !== '') {
          const parkKey = (upstreamOptions as { taskSessionKey?: string | undefined }).taskSessionKey
          trace('shim', 'task suspended (non-stream) — tool handed to DSH', { parkKey, uniqueKey: nonStreamKey, toolCallId: serverCalls[0]!.id, sandboxId: result.sandboxId })
          pendingTasks.set(parkKey, {
            uniqueKey: nonStreamKey,
            conversationId: result.conversationId ?? '',
            accountId: credentials.accountId,
            nextSeq: result.nextSeq ?? 1,
            toolSeq: result.toolSeq ?? 0,
            // The sandbox the runtime declared. Parking `''` made every result
            // arrive for a sandbox the server could not resolve, and the task
            // agent reported the tool as failed even though the host ran it.
            sandboxId: result.sandboxId ?? '',
            toolCallId: serverCalls[0]!.id,
            toolName: result.serverToolName ?? serverCalls[0]!.name,
            workspace: taskWorkspaceOf(upstreamOptions),
            streamLastId: 0,
            streamText: result.parkedText ?? '',
            emittedTextLen: result.emittedTextLen ?? (result.parkedText?.length ?? 0),
            // Carried across legs so a cancellation can interrupt the SERVER.
            replyMessageId: result.replyMessageId ?? livePending?.replyMessageId ?? '',
            stream: result.parkedStream,
            streamState: result.parkedState,
            awaitingToolResult: true,
            at: Date.now(),
          })
          /**
           *
           */
        }
        if (process.env.DSH_DOUBAO_TRACE_TASK === '1') {
          process.stderr.write('[final] textLen=' + emulated.text.length + ' calls=' + emulated.calls.length + ' taskState=' + String(upstreamOptions.taskState !== undefined) + '\n')
        }
        const content = [
          emulated.text,
          result.images.length > 0 ? await imageMarkdownLocal(result.images) : '',
        ].filter((part) => part !== '').join('\n\n')
        const usage = resolveChatUsage({
          messages: parsed.messages ?? [],
          ...(parsed.tools !== undefined ? { tools: parsed.tools } : {}),
          ...(emulatedContractText !== '' ? { emulatedContractText } : {}),
          cachedPrefixMessages,
          answerText: content,
          ...(result.reasoningText !== undefined ? { reasoningText: result.reasoningText } : {}),
          ...(emulated.calls.length > 0 ? { toolCalls: emulated.calls } : {}),
        })
        statsTracker.recordSuccess({
          model: sent.id,
          ...(sessionKey !== undefined ? { sessionKey } : {}),
          ...(dshSessionId !== undefined ? { dshSessionId } : {}),
          stream: false,
          continuation: isContinuationTurn,
          usage,
          ttftMs: null,
          durationMs: Math.max(0, completedAt - chatStartedAt),
          decodeMs: 0,
          ...(result.telemetry?.contextWindowUsage !== undefined
            ? { upstreamContextWindow: result.telemetry.contextWindowUsage }
            : {}),
          ...(result.telemetry?.firstPacketCostMs !== undefined
            ? { upstreamFirstPacketMs: result.telemetry.firstPacketCostMs }
            : {}),
          ...(result.telemetry?.ackCostMs !== undefined
            ? { upstreamAckMs: result.telemetry.ackCostMs }
            : {}),
          now: completedAt,
        })
        writeJson(res, 200, {
          id: `doubao-${completedAt}`,
          object: 'chat.completion',
          created: Math.floor(completedAt / 1000),
          // Doubao's reply carries no model identifier we can read back, so
          // this field is a REQUEST-side record and nothing more. The name is
          // repeated in `requested_model` because a bare key like "0" or
          // "seed-lite-7b" means nothing to a reader.
          model: sent.id,
          requested_model: describeRequestedModel(parsed.model),
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: content === '' ? ' ' : content,
              ...(result.reasoningText !== '' ? { reasoning_content: result.reasoningText } : {}),
              ...(emulated.calls.length > 0
                ? {
                    tool_calls: emulated.calls.map((call) => ({
                      id: call.id,
                      type: 'function',
                      function: { name: call.name, arguments: call.arguments },
                    })),
                  }
                : {}),
            },
            finish_reason: emulated.calls.length > 0 ? 'tool_calls' : 'stop',
          }],
          usage: usage.openai,
        })
        return
      }

      await streamCompletion(
        res, prompt, parsed, upstreamOptions, remember,
        () => sessions.forget(continuityKey),
        emulate,
        { signal, onActivity, clientGone },
        {
          modelId: sent.id,
          sessionKey,
          dshSessionId,
          isContinuationTurn,
          cachedPrefixMessages,
          emulatedContractText,
          isTaskTurn,
          // Reply handle carried from the suspended task, so a cancellation
          // on THIS leg can still interrupt the right server reply.
          ...(livePending?.replyMessageId !== undefined && livePending.replyMessageId !== ''
            ? { replyMessageId: livePending.replyMessageId, conversationId: livePending.conversationId }
            : {}),
        },
      )
    } catch (error) {
      writeFailure(res, error)
    }
  }

  /** Synchronous view of the origin; undefined until the socket is bound. */
  const baseUrlSync = (): string | undefined => {
    const address = server.address()
    if (address === null || typeof address === 'string') return undefined
    return `http://127.0.0.1:${address.port}`
  }

  return {
    baseUrl,
    baseUrlSync,
    token: () => SHARED_SECRET,
    stats: () => statsTracker.snapshot(sessions.size),
    resetStats: () => { statsTracker.reset() },
    branches: () => branches,
    async close() {
      await ready.catch(() => {})
      // `server.close()` only stops accepting; it waits for every live
      // connection to end. An in-flight stream (or a keep-alive client between
      // requests) therefore kept `dispose` pending for minutes, so the sockets
      // are dropped explicitly.
      server.closeAllConnections?.()
      // `close()` still resolves only once the last connection is really gone,
      // and a wedged socket must not hold plugin disposal hostage.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 2_000)
        timer.unref?.()
        server.close(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    },
  }
}









