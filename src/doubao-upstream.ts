/**
 * Doubao upstream client.
 *
 * Endpoint: POST https://www.doubao.com/chat/completion
 *
 * Three request details decide whether the call succeeds or is challenged with
 * a slider CAPTCHA (verified in M2 — getting any of them wrong silently turns a
 * working session into `710022004 rate limited`):
 *
 *   1. User-Agent must carry the `SamanthaDoubao/<version>` suffix.
 *   2. Referer must be the `chrome://doubao-chat/` scheme, NOT an https URL.
 *   3. sec-ch-ua must use the real client-hints brand string.
 *
 * No `a_bogus` signature is required; the server accepts a cookie-authenticated
 * request without it.
 *
 * The response is a ByteDance-specific streaming variant, NOT standard SSE.
 * Frames are three lines — `id:`, `event:`, `data:` — followed by a blank
 * line, so a generic `data:`-only SSE parser silently drops everything.
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { hostname, homedir, tmpdir } from 'node:os'
import { browserRelayChat, browserRelayEnabled } from './doubao-browser-relay.ts'
import { DOUBAO_SIGN_DEFAULTS, signUrl } from './doubao-abogus.ts'
import { buildBranchCreateBody, type BranchCreateInput } from './doubao-branch.ts'
import { readClientIdentity } from './doubao-client-identity.ts'
import { basename, dirname, isAbsolute, join, relative as relativeTo } from 'node:path'
import {
  findDoubaoUserDataDir,
  loadDoubaoCredentials,
  CORE_AUTH_COOKIE_NAMES,
  REQUIRED_COOKIE_NAMES,
  type DoubaoCredentials,
} from './doubao-auth.ts'
import {
  CHAT_AGENT_MODE,
  TASK_AGENT_MODE,
  CREATION_BLOCK_TYPE,
  DOUBAO_IMAGE_MODEL_ID,
  type DoubaoSkillName,
  findDoubaoModel,
  findReasoningLevel,
  inputSkillOf,
  isTaskModel,
  levelIdOf,
  needDeepThinkValue,
  taskInputLimitFor,
  TASK_RUNTIME_LOCAL_PC,
  TASK_SANDBOX_AUTH_ALLOW_ALL,
} from './doubao-catalog.ts'

import { debugToolMapping, taskToolCallToDshCall, taskWorkspaceOperationsToDshCalls } from './doubao-tools.ts'
import type { TaskStreamState } from './doubao-task-session.ts'
import { trace } from './doubao-trace.ts'
import type { EmulatedToolCall, InboundTool } from './doubao-tools.ts'

export const CHAT_ENDPOINT = 'https://www.doubao.com/chat/completion'
export const QUOTA_ENDPOINT =
  'https://www.doubao.com/alice/commerce/sale/subscription/quota/summary/'
export const ACCOUNT_ENDPOINT = 'https://www.doubao.com/passport/account/info/v2/'
export const TOOL_LOCAL_ACK_ENDPOINT = 'https://www.doubao.com/alice/office/tool_local/msg/ack'
export const TOOL_LOCAL_UPLOAD_ENDPOINT =
  'https://www.doubao.com/alice/office/tool_local/upload_command_result'
export const TOOL_LOCAL_COMPLETE_ENDPOINT =
  'https://www.doubao.com/alice/office/tool_local/msg/complete'
/**
 * Where a finished `tool_call` result goes.
 *
 * 「工作任务」 dispatches TWO different kinds of work down the same `msg/ack`
 * poll, and they are reported to TWO different endpoints:
 *
 *   body.cmd_call  → `local.workspace.apply` (its own `.sessions/` bookkeeping)
 *                  → {@link TOOL_LOCAL_UPLOAD_ENDPOINT}
 *   body.tool_call → a REAL tool invocation (`Bash`, `Read`, …)
 *                  → THIS endpoint
 *
 * Only the `cmd_call` half was implemented, which is why a task turn could
 * initialize its workspace and then sit there: the actual `Bash` it asked for
 * was never answered, and the desktop client — when it happened to be running —
 * answered it instead. Verified against a client capture (2026-11-25): a task
 * turn ran `cmd_call` seq 0-3, then `tool_call` seq 4 `Bash`, whose result went
 * to this endpoint as `{sandbox_id, device_id, tool_result{id,name,content}}`.
 */
export const TOOL_LOCAL_UPLOAD_TOOL_CALL_ENDPOINT =
  'https://www.doubao.com/alice/office/tool_local/upload_tool_call_result'
export const ACTION_BAR_BRIEF_LIST_ENDPOINT =
  'https://www.doubao.com/alice/slot/action_bar_v3/brief_list'

/**
 * Client version strings. These are the desktop app build this was last
 * verified against (M9), and they MOVE with every Doubao release — a newer app
 * sends different values here and a very old one will eventually stop being
 * accepted. Re-check them whenever Doubao auto-updates; the risk-control layer
 * compares them against the session it sees.
 */
export const DOUBAO_VERSION = '2.31.4'
export const RUNTIME_VERSION = '3.39.0'
const CHROMIUM_VERSION = '147.0.7727.149'

/**
 * 「工作任务」请求所用的桌面客户端 UA / Referer。
 *
 * 来自抓包实证（docs/豆包工作抓包_解析结果/120_POST_...chat_completion...），
 * 与桌面身份（aid=582478 / device_id=1722282465577163）是同一套指纹。
 *
 * 为什么单独定义而不复用浏览器指纹：登录是浏览器扫码，指纹文件里存的是
 * `Chrome/158` 无后缀的网页 UA；而 task 请求讲的是桌面客户端语言。两套身份
 * 混搭（桌面 query + 网页 UA）虽然实测也能通，但会在风控层留下不一致的
 * 指纹。用抓包的真实桌面 UA 让 UA / Referer / sec-ch-ua 与 query 完全一致，
 * 是最不容易触发 710022004 的组合。已用同一份 body 实测通过（code=none）。
 */
const DEFAULT_TASK_DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/2.37.16'

/**
 * 用户可配置的桌面 UA override。
 *
 * 由插件 apply() 从设置 `taskDesktopUa` 装入（见 doubao-config.ts）。留空时
 * 回落到抓包实证的默认值。用 getter 而不是常量快照，是为了让设置改动
 * 立即生效，不必重启宿主。
 */
let taskDesktopUaOverride: string | undefined
export function setTaskDesktopUaOverride(value: string | undefined): void {
  taskDesktopUaOverride = value
}
function taskDesktopUa(): string {
  return taskDesktopUaOverride ?? DEFAULT_TASK_DESKTOP_UA
}

const TASK_DESKTOP_REFERER = 'https://www.doubao.com/'
const TASK_DESKTOP_SEC_CH_UA = '"Chromium";v="147", "Not.A/Brand";v="8"'

/**
 * Frozen, non-secret client identity.
 *
 * These are constant across Doubao sessions and are NOT credentials. Keeping
 * them fixed is what makes an external request look like the same install to
 * the risk-control layer.
 */
export const CLIENT_PARAMS = {
  aid: '582478',
  real_aid: '582478',
  version_code: '20800',
  pc_version: DOUBAO_VERSION,
  device_id: '2697515174213273',
  tea_uuid: '2697515174213273',
  web_id: '7677868049198630415',
  fp: 'verify_2697515174213273',
  chromium_version: CHROMIUM_VERSION,
  runtime_version: RUNTIME_VERSION,
  channel: 'win',
  language: 'zh',
  region: 'CN',
  sys_region: 'CN',
  tz_name: 'Asia/Shanghai',
  pkg_type: 'release_version',
  client_platform: 'pc_client',
  device_platform: 'web',
  doubao_device_platform: 'desktop',
  web_platform: 'desktop',
  samantha_web: '1',
  'use-olympus-account': '1',
} as const

/**
 * Optional fingerprint captured from the SAME browser profile that produced the
 * QR-login cookies. This is local configuration, never credentials.
 *
 * Browser login and request identity are separate: a web cookie presented with
 * desktop-only ids, UA and Referer is exactly the mismatch that can trigger
 * 710022004. The file lets this machine use its own web ids without hard-coding
 * them into the plugin or changing the login flow.
 */
export interface DoubaoBrowserFingerprint {
  userAgent?: string
  referer?: string
  secChUa?: string
  query?: Record<string, string>
}

let cachedBrowserFingerprint: DoubaoBrowserFingerprint | null | undefined
/** Warn at most once per process about a missing web identity. */
let warnedMissingFingerprint = false

function browserFingerprint(): DoubaoBrowserFingerprint | null {
  if (cachedBrowserFingerprint !== undefined) return cachedBrowserFingerprint
  try {
    const path = join(homedir(), '.dsh', 'doubao-browser-fingerprint.json')
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as DoubaoBrowserFingerprint
    cachedBrowserFingerprint = parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    cachedBrowserFingerprint = null
  }
  return cachedBrowserFingerprint
}

/**
 * The identity a request presents for one query/body field.
 *
 * ORDER OF TRUTH, highest first:
 *
 *  1. the installed DESKTOP CLIENT's own `device_id` / `device_name`, read from
 *     its profile (`doubao-client-identity.ts`). This is the machine the server
 *     has on record, so it is the only value that can make a
 *     「工作任务 · 本地电脑」 dispatch actually happen — the previous behaviour,
 *     a frozen `device_id` copied from another machine, is why the server
 *     answered 「请前往 <device_name> 电脑上继续对话」 instead of dispatching;
 *  2. the captured WEB identity (`doubao-browser-fingerprint.json`), for a
 *     machine where no desktop app is installed but the browser is signed in;
 *  3. the frozen {@link CLIENT_PARAMS} constants, unchanged last resort.
 *
 * The frozen constants stay as they are on purpose: a machine with neither the
 * client nor a captured fingerprint must behave exactly as it did before, and
 * rewriting them would only move the mismatch somewhere else.
 *
 * NOT A CREDENTIAL. Every field here is public install identity — it rides in
 * the query string of the app's own requests.
 */
export function clientParam(name: keyof typeof CLIENT_PARAMS): string {
  const client = readClientIdentity()
  if (client !== undefined) {
    switch (name) {
      // `tea_uuid` and `web_id` are the same install id as `device_id` in the
      // app's own requests (capture: all three are 1722282465577163 /
      // 7626407124897416704 for one install), so they follow it rather than
      // keeping a value that belongs to a different machine.
      case 'device_id':
      case 'tea_uuid':
        if (client.deviceId !== undefined) return client.deviceId
        break
      case 'fp':
        if (client.deviceId !== undefined) return `verify_${client.deviceId}`
        break
      case 'web_id':
        if (client.webId !== undefined) return client.webId
        if (client.deviceId !== undefined) return client.deviceId
        break
      case 'pc_version':
        if (client.appVersion !== undefined) return client.appVersion
        break
      /**
       * THE DESKTOP APP'S OWN `aid`.
       *
       * This is the field that silently broke every `tool_local` poll. The task
       * runtime's message id is `<unique_key>:<device_id>:<aid>:message:<seq>`,
       * and the `aid` in it is the DESKTOP app's — even on a request whose query
       * was signed with the captured browser identity. Reading the browser's
       * `aid` (497858) here produced ids the server had never created, so every
       * `msg/ack` answered 710010702 and the turn hung with the client closed.
       * The client is installed, so its own `aid` is the correct one.
       */
      case 'aid':
      case 'real_aid':
        return CLIENT_PARAMS.aid
      default:
        break
    }
  }
  return browserFingerprint()?.query?.[name] ?? CLIENT_PARAMS[name]
}

/**
 * Whether this machine can host a 「工作任务 · 本地电脑」 at all.
 *
 * The task runtime is registered by the desktop client against its own
 * `device_id`/`device_name`; without those the server refuses the task at
 * admission time (measured 2026-11-26: HTTP 200, then
 * 「请前往 <device_name> 电脑上继续对话」 with no `tool_local` command ever
 * dispatched). Callers use this to say so up front instead of letting the user
 * wait for a turn that cannot succeed.
 */
export function localTaskRuntimeAvailable(): boolean {
  const client = readClientIdentity()
  return client?.deviceId !== undefined
}

/** The `device_name` the task runtime registers under, when known. */
export function registeredDeviceName(): string | undefined {
  return readClientIdentity()?.deviceName
}

/** The default Doubao assistant; content routing means the model is chosen server-side. */
export const DEFAULT_BOT_ID = '7338286299411103781'

/** Headers that make an external request indistinguishable from the app's. */
export function buildHeaders(
  credentials: DoubaoCredentials,
  extra: Record<string, string> = {},
  fingerprint: DoubaoBrowserFingerprint | null = browserFingerprint(),
): Record<string, string> {
  return {
    'User-Agent': fingerprint?.userAgent ?? (
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
      `Chrome/147.0.0.0 Safari/537.36 SamanthaDoubao/${DOUBAO_VERSION}`
    ),
    Referer: fingerprint?.referer ?? 'chrome://doubao-chat/',
    accept: '*/*',
    'accept-language': 'zh-CN,zh;q=0.9',
    'sec-ch-ua': fingerprint?.secChUa ?? '"Chromium";v="147", "Not.A/Brand";v="8"',
    'sec-ch-ua-mobile': '?0',
    'sec-ch-ua-platform': '"Windows"',
    'sec-fetch-dest': 'empty',
    'sec-fetch-mode': 'cors',
    'sec-fetch-site': 'same-origin',
    'agw-js-conv': 'str',
    'x-flow-trace': `${randomUUID().replace(/-/g, '')}-${randomUUID().replace(/-/g, '')}-01`,
    'last-event-id': 'undefined',
    // Rotate cookies the server handed back on earlier responses
    // (x-ms-token / bd_sso_hi3jfd) so a long-lived session stays valid.
    cookie: applyRenewals(credentials.header),
    ...extra,
  }
}

export function buildQueryUrl(
  endpoint: string,
  msToken?: string,
  fingerprint: DoubaoBrowserFingerprint | null = browserFingerprint(),
  preferDesktopIdentity = false,
): string {
  // TWO DISJOINT SHAPES, NEVER A MERGE.
  //
  // A captured browser profile supplies the COMPLETE web identity, and a web
  // request must not carry desktop-only fields (`runtime_version`,
  // `chromium_version`, `channel`, `client_platform`) — the captured chat
  // request has none of them, and adding them back makes the query describe a
  // client that did not send it. So the old either/or rule stays for chat.
  //
  // A task turn is the one case that needs the DESKTOP shape: the server checks
  // that the machine's runtime is registered before dispatching any `tool_local`
  // command, so the query must name the desktop app's `aid`/`device_id` — see
  // the measured failure in `doubao-client-identity.ts`. There the browser
  // fingerprint is ignored entirely, and the client's own ids are substituted
  // into the desktop shape.
  const desktop = preferDesktopIdentity ? readClientIdentity() : undefined
  let base: Record<string, string>
  if (preferDesktopIdentity) {
    base = { ...CLIENT_PARAMS }
    if (desktop?.deviceId !== undefined) {
      base.device_id = desktop.deviceId
      base.tea_uuid = desktop.deviceId
      base.fp = `verify_${desktop.deviceId}`
      // `web_id` on a task request is the desktop app's own id; deriving it from
      // the device id is what the app does when it has no separate value.
      base.web_id = desktop.webId ?? desktop.deviceId
    }
    if (desktop?.webId !== undefined) base.web_id = desktop.webId
    if (desktop?.appVersion !== undefined) {
      base.pc_version = desktop.appVersion
      base.doubao_pc_version = desktop.appVersion
    }
  } else {
    base = { ...(fingerprint?.query ?? CLIENT_PARAMS) }
  }
  const params = new URLSearchParams({ ...base, web_tab_id: randomUUID() })
  if (msToken) params.set('msToken', msToken)
  return `${endpoint}?${params.toString()}`
}

export interface DoubaoMessage {
  role: 'user' | 'assistant'
  content: string
}

export interface DoubaoUsage {
  /** Input + output token accounting when the server reports it. */
  promptTokens?: number
  completionTokens?: number
}

/** Server-reported context window breakdown from Doubao's `context_window_usage`. */
export interface DoubaoContextWindowUsage {
  systemPrompt: number
  messages: number
  skills: number
  tools: number
  totalWindowSize: number
  /** Sum of systemPrompt + messages + skills + tools reported by upstream. */
  totalUsed: number
}

/** Optional timing and window telemetry emitted on upstream SSE frames. */
export interface DoubaoUpstreamTelemetry {
  contextWindowUsage?: DoubaoContextWindowUsage
  ackCostMs?: number
  firstPacketCostMs?: number
  finishTimeMs?: number
  finishReasonChat?: string
}

/** One generated image from a creation block (`block_type: 2074`). */
export interface DoubaoImage {
  /** Server task id for this creation. */
  taskId?: string
  /** Stable asset key, e.g. `tos-cn-i-…/rc_gen_image/<uuid>.jpeg`. */
  key?: string
  /** Best available URL: original > preview > thumb. */
  url: string
  width?: number
  height?: number
}

export interface DoubaoChatResult {
  text: string
  /**
   * The `unique_key` this turn was actually sent under.
   *
   * A fresh 「工作任务」 lets `buildChatBody` mint the key and adopts it, so this
   * is the ONLY place a caller can learn it. Parking a tool handoff without it
   * produces message ids the server cannot resolve
   * (`:device:aid:message:0`), the result is rejected, and the resumed turn comes
   * back empty.
   */
  uniqueKey?: string
  /** `seq` a handed-over tool was dispatched on, for the result post. */
  toolSeq?: number
  /** Where polling resumes after the tool result is posted. */
  nextSeq?: number
  /** Live SSE reader to keep draining on the next leg (see `runTaskTurn`). */
  parkedStream?: unknown
  /** Answer text collected before the handoff. */
  parkedText?: string
  /**
   * The `sandbox_id` the runtime declared for this turn.
   *
   * REQUIRED on every tool result: it is how the server matches the answer to the
   * workspace it dispatched into. Parking `''` — as an earlier revision did — made
   * every result arrive for a sandbox the server could not resolve, and the task
   * agent reported the tool as failed (「读取失败」) even though the host had run it
   * successfully.
   */
  sandboxId?: string
  /** Model identifier reported by the server for this reply, if any. */
  /**
   * The tool name AS THE SERVER ISSUED IT (`Read`, `Bash`).
   *
   * Distinct from `toolCalls[0].name`, which is the mapped DSH name (`read`,
   * `bash`). The result must be reported under the SERVER's spelling: a mismatch
   * leaves the dispatch unanswered, and the task agent then reports that the tool
   * 「调用不通」 even though the host ran it successfully.
   */
  serverToolName?: string
  /**
   * Shared accumulator for the task's one upstream stream.
   *
   * Carried on the result so the caller can park it: every later leg appends to
   * THIS object, which is how text gathered before a tool handoff survives into
   * the final answer.
   */
  parkedState?: TaskStreamState
  /** Cumulative stream text already emitted to the host, for delta de-duplication. */
  emittedTextLen?: number
  /** Model identifier reported by the server for this reply, if any. */
  model?: string
  conversationId?: string
  messageId?: string
  /** The assistant reply id (`chat_id`), for break_stream_msg. */
  replyMessageId?: string | undefined
  reasoningText?: string
  /** True when the server routed to a thinking-capable model. */
  thinking: boolean
  /** Tool calls delegated to this request's declared DSH functions. */
  toolCalls?: EmulatedToolCall[]
  /**
   * Images produced by a skill turn (`input_skill: imageGen`).
   *
   * Empty unless the request asked for a creation. The URLs are signed but
   * long-lived (`x-expires` in 2037 on the captured ones), so they can be
   * handed straight to the user or downloaded.
   */
  images: DoubaoImage[]
  /**
   * The agent the server says served this turn (`intention_agent_name`).
   *
   * Not a model identifier — it names the server-side AGENT, which is how a
   * 「工作任务」 turn becomes visible at all: chat turns and task turns use the
   * same endpoint and the same stream, and this field is the only read-back
   * evidence of which one was actually used.
   */
  intentionAgent?: string
  /** Server-side telemetry parsed from `ext.context_window_usage` and timing tags. */
  telemetry?: DoubaoUpstreamTelemetry
}

/**
 * Extra evidence about a failure, carried on the error itself.
 *
 * Classification needs more than the business code: an HTTP status, whether
 * the transport (fetch/reader) failed, and whether the answer was cut off all
 * map to different kinds and different retry decisions. Keeping that evidence
 * on the error means the classifier never has to re-derive it from a message
 * string, and a throw site can declare its own class when the shape is
 * unusual (`kind`).
 */
export interface DoubaoUpstreamErrorMeta {
  /** HTTP status of the failing response, when there was one. */
  httpStatus?: number
  /** The socket/fetch itself failed — the server never answered. */
  transport?: boolean
  /** The stream ended before the reply did: the answer is partial. */
  truncated?: boolean
  /** Classify as this kind regardless of code/status. */
  kind?: DoubaoErrorKind
  /**
   * The plugin refused the turn locally, before any byte reached the network.
   *
   * Needed because a local cooldown reuses the upstream risk-control code and
   * message shape: without this flag a blocked retry looks identical to a fresh
   * challenge, and recovery logic would try to "rescue" a turn that never ran.
   */
  local?: boolean
}

export class DoubaoUpstreamError extends Error {
  readonly httpStatus: number | undefined
  readonly transport: boolean
  readonly truncated: boolean
  readonly kindHint: DoubaoErrorKind | undefined
  readonly local: boolean

  constructor(
    message: string,
    readonly code?: number,
    readonly rateLimited = false,
    meta: DoubaoUpstreamErrorMeta = {},
  ) {
    super(message)
    this.name = 'DoubaoUpstreamError'
    this.httpStatus = meta.httpStatus
    this.transport = meta.transport === true
    this.truncated = meta.truncated === true
    this.kindHint = meta.kind
    this.local = meta.local === true
  }
}

/** Per-request knobs. Every field is optional and every default reproduces the
 *  desktop app's own behaviour, so an un-parameterised call is unchanged. */
export interface ChatRequestOptions {
  /** Called as soon as the assistant reply id is known. */
  onReplyId?: (replyMessageId: string) => void
  /** Continue an existing conversation instead of opening a new one. */
  conversationId?: string
  /**
   * Force the Node HTTP path even when browser relay is enabled.
   *
   * A fork child MUST continue a specific server-side conversation; browser
   * relay navigates to a fresh chat page each turn and cannot do that. The shim
   * sets this for the first turn of a fork whose branch was created eagerly.
   */
  forceNode?: boolean
  /**
   * The `model_item_key` to request — one of {@link DOUBAO_MODELS}.
   *
   * Defaults to 自动, matching what the app sends when the user has not chosen.
   * Forwarded VERBATIM: the values are a mix of string slugs and numeric enums,
   * so they must never be parsed to a number.
   */
  modelKey?: string
  /**
   * Doubao SKILL to run the turn under — the capability axis.
   *
   * Orthogonal to `modelKey`: `imageGen` (3) makes Doubao answer with a
   * creation block (real generated images) while still riding the chat
   * endpoint. Verified live 2026-11-02: `input_skill: {skill_id:"3",
   * skill_type:3}` returns `rc_gen_image/*.jpeg` from Seedream 5.0.
   */
  skill?: DoubaoSkillName
  /**
   * Reasoning effort: `low` | `mid` | `high`, mapping to `reasoning_effort`
   * 3 / 4 / 5.
   *
   * Defaults to 高 (5), the level the desktop app itself starts on. All three
   * values were read off the running client — see {@link DOUBAO_REASONING_LEVELS}.
   */
  reasoningLevel?: 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  /**
   * `option.agent_mode` / `ext.agent_mode`.
   *
   * VERIFIED: the desktop app sends 1 for BOTH ordinary chat and a 「工作任务」
   * (a real 2026-09-15 task request carries 1). Kept explicit so these small
   * integers are never confused with the numeric model keys, which are also
   * small integers.
   */
  agentMode?: number
  /**
   * Send the request as a 「工作任务 · 本地电脑」 instead of a plain chat.
   *
   * DEFAULTS TO TRUE. The whole point of this route is that the executing
   * machine is this one, which is where the Harness already runs its tools; the
   * cloud VM runtime (`runtime_type: 1`) puts execution somewhere we cannot
   * reach.
   *
   * What travels: `ext.general_task_param` as a JSON *string* — the client's own
   * shape, transcribed from a captured request. Its presence is what makes the
   * server treat the turn as a task (the client's `is_general_task` check is
   * `!!ext.general_task_param`); `agent_mode` stays 1.
   *
   * Set `DSH_DOUBAO_TASK=0` in the host environment to fall back to plain chat
   * without a rebuild — the escape hatch for a server-side rejection.
   */
  taskMode?: boolean
  /**
   * Ask for the 深度思考 pass (probe knob; see `buildChatBody`).
   */
  deepThink?: boolean
  /**
   * Continue the conversation named by {@link ChatRequestOptions.conversationId}
   * instead of opening a new one.
   *
   * The client sends `need_create_conversation: false` plus the id it got back;
   * omitting both starts a fresh thread. Set by the shim from its own
   * conversation store (see `doubao-session.ts`).
   */
  continueConversation?: boolean
  /**
   * Directory the task declares as its workspace.
   *
   * The cloud plans against these paths, so they must be real on THIS machine.
   * Defaults to `DSH_DOUBAO_WORKSPACE`, then `process.cwd()`.
   */
  workspace?: string
  /** DSH functions declared on this request; never expanded to undeclared tools. */
  declaredTools?: readonly InboundTool[]
  /**
   * Per-machine tool availability, written into `task_input_json.project_context`
   * so the task agent plans against reachable tools on its first try.
   */
  taskToolAvailability?: {
    runnableTools?: readonly string[]
    unavailableTools?: readonly string[]
  }
  /**
   * The suspended 「工作任务」 this request continues, if any.
   *
   * Supplied by the shim from its `PendingTaskStore` when a request arrives
   * carrying a `role: "tool"` result. Without it a task turn starts fresh; with
   * it, one more leg of the cycle runs (`doubao-upstream.ts` → `runTaskTurn`).
   */
  taskState?: {
    uniqueKey: string
    startSeq: number
    conversationId?: string | undefined
  }
  /**
   * 跳过 `a_bogus` 签名，直接发不带签名的请求。
   *
   * 只用于诊断和对照实验：豆包会以 `710022004` 拒绝这类请求。生产路径
   * 永远要签名，留这个开关是为了能在一个已知可用的会话上复现
   * 「签名 vs 无签名」的差异，而不必改代码。
   */
  unsigned?: boolean
}

/* ------------------------------------------------------------------ *
 * 「工作任务 · 本地电脑」
 * ------------------------------------------------------------------ */

/**
 * Stable-per-process id that rides along as `client_env_id`.
 *
 * The client generates one per app environment; ours is per host process so a
 * restart looks like a new environment, which is exactly what it is.
 */
const CLIENT_ENV_ID = randomUUID()

/**
 * Stable-per-process id that rides along as `sandbox_env_id`.
 *
 * WHAT IT IS. The sandbox ENVIRONMENT, as opposed to the sandbox INSTANCE.
 * The captured client sends both:
 *
 *   sandbox_id      `deferred-sandbox-<uuid>` on the FIRST turn of a chat,
 *                   then the RESOLVED `sandbox-<uuid>` on every later turn —
 *                   so it identifies one concrete sandbox instance.
 *   sandbox_env_id  a DIFFERENT uuid that stays the SAME across turns of the
 *                   same chat, and across DIFFERENT chats on the same machine
 *                   (capture `豆包工作抓包6` shows `c69f8c80-…` for both a
 *                   Doubao chat folder and a DSH workspace folder).
 *
 * So `sandbox_env_id` identifies the ENVIRONMENT the sandbox belongs to, and
 * `sandbox_id` identifies the instance inside it. The server uses the pair to
 * resolve which sandbox a `tool_local` result belongs to.
 *
 * WHY WE SEND IT. The plugin's own capture (`豆包工作抓包4`/`5`, sid891) shows
 * an older build sending `sandbox_env_id` WITHOUT `action`/`server_do_compare`
 * — a shape the real client does not use. Matching the real client's shape
 * (`action: 0`, `server_do_compare: true`, `folder_name`, `sandbox_env_id`)
 * is the point of this change; the env id itself is a per-process constant
 * here, because this plugin IS the sandbox runtime.
 */
const SANDBOX_ENV_ID = randomUUID()

/** Whether a request asks for local-PC task mode. Default: OFF — see below. */
export function taskModeEnabled(options: ChatRequestOptions): boolean {
  if (options.taskMode !== undefined) return options.taskMode
  // Selecting a 「工作任务」 model (2.1 Lite = seed-lite-7b, 2.1 Pro = 5, 自动 = 9)
  // automatically switches the turn into task mode (mode_id: "3", agent_mode: 1).
  if (isTaskModel(options.modelKey)) return true
  const flag = process.env.DSH_DOUBAO_TASK
  return flag === undefined ? false : /^(1|true|on|yes)$/i.test(flag.trim())
}

/**
 * The directory this machine declares to the task runtime.
 *
 * THE FALLBACK ORDER MATTERS. `process.cwd()` is LAST on purpose: under the
 * Desktop shell the Host process is spawned with `cwd` set to the PROFILE
 * directory, so `process.cwd()` is `~/.dsh/profiles/desktop` — the profile,
 * not the user's project. A task turn that declared that as its workspace made
 * Doubao answer "your workspace is ~/.dsh/profiles/desktop" while the session's
 * actual cwd was somewhere else entirely.
 *
 * The real cwd arrives as {@link ChatRequestOptions.workspace}, filled in by
 * the shim from the transcript's `Current working directory:` line.
 * `DSH_DOUBAO_WORKSPACE` stays the TOP override: setting it is an explicit
 * instruction, and an explicit instruction outranks an inferred value.
 */
export function taskWorkspaceOf(options: ChatRequestOptions): string {
  return process.env.DSH_DOUBAO_WORKSPACE ?? options.workspace ?? process.cwd()
}

/**
 * Build `ext.general_task_param` — the field that makes a turn a 工作任务.
 *
 * Transcribed field-for-field from a real 「工作任务 · 本地电脑」 request the
 * desktop client sent (recovered from the app's own IndexedDB message store,
 * then re-captured from the live client on 2026-11-25 / 2026-11-26):
 *
 *   action                     0 — the client's own constant
 *   thread_local_message_id    the local message id being submitted
 *   client_option              the workspace and the sandbox/authorisation policy
 *   runtime_type               2 — Local_PC; the cloud VM would be 1
 *   agent_task_param           the same facts again, device-side
 *   server_do_compare          true — the client asks the server to compare
 *
 * WHAT CHANGED AND WHY. An earlier build of this plugin sent a DIFFERENT
 * shape: no `action`, no `server_do_compare`, no `folder_name`, no
 * `sandbox_env_id`, plus an invented `agent_task_param_change` and an invented
 * `need_modify_conversation`. The captured client sends none of those, so the
 * extra keys were pure invention and the missing ones were real gaps. The
 * envelope now matches the capture.
 *
 * `agent_task_param_change` was REMOVED rather than kept: the real client
 * never sends it, and a key the server has never seen is a risk-control
 * signal, not a compatibility aid.
 *
 * Paths are computed from THIS machine rather than copied, because the cloud
 * plans against them: a workspace that does not exist here would make the task
 * fail inside the runtime instead of at submit time. `local_device_id` and
 * `local_app_id` reuse the frozen client identity already in {@link CLIENT_PARAMS}
 * — the captured request carries the same two values, so they are the same
 * install identity and not per-request state.
 */
export function buildGeneralTaskParam(
  localMessageId: string,
  workspace: string,
  prompt?: string,
  /** Per-machine tool availability, folded into `task_input_json.project_context`. */
  availability?: { runnableTools?: readonly string[]; unavailableTools?: readonly string[] },
): Record<string, unknown> {
  const userData = findDoubaoUserDataDir()
  const agentWorkspace = userData === undefined
    ? join(tmpdir(), 'dsh-doubao-agent-workspace')
    : join(userData, 'Default', '.doubao', 'agent_mode', 'workspace')
  /**
   * `task_input_json` rides only on a TASK MODEL's turn.
   *
   * The captured client sends it for a task model; for an ordinary chat turn
   * the envelope carries only `server_do_compare`. The `prompt` argument is
   * therefore only meaningful for a task model — the call site passes
   * `undefined` otherwise.
   */
  const taskInputJson = prompt === undefined
    ? undefined
    : JSON.stringify(buildTaskInputJson(prompt, {
      ...availability,
      workspace,
    }))
  return {
    /**
     * `action: 0` — the client's own constant for a plain task turn.
     *
     * Present on every captured real-client request; its absence was one of
     * the ways this envelope stopped matching the client's fingerprint.
     */
    action: 0,
    thread_local_message_id: [localMessageId],
    client_option: {
      shared_folder_path: [workspace, agentWorkspace],
      enable_sandbox: true,
      os: process.platform === 'win32' ? 'Windows' : process.platform,
      client_env_id: CLIENT_ENV_ID,
      /**
       * `sandbox-` prefix, NOT `route-`.
       *
       * The captured desktop client (2026-11-26, capture 4) declares
       * `sandbox-3fc0defc-…` here AND echoes the same id on every
       * `upload_tool_call_result`. The earlier `route-` prefix was invented: the
       * server could not resolve a sandbox by that id, and tool results posted
       * against it were treated as having run in a sandbox that does not exist —
       * matching the reported 「读取失败」 while the host side had succeeded.
       */
      sandbox_id: `sandbox-${randomUUID()}`,
      workspace,
      agent_workspace: {
        agent_workspace: agentWorkspace,
        local_skill_paths: [join(homedir(), 'Doubao', 'skills'), join(homedir(), '.agents', 'skills')],
      },
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
      /**
       * The sandbox ENVIRONMENT id — see {@link SANDBOX_ENV_ID}.
       *
       * The captured client pairs it with `sandbox_id`: the env id is stable
       * for the environment, the sandbox id names the instance in it. This
       * plugin is the runtime, so its process is the environment.
       */
      sandbox_env_id: SANDBOX_ENV_ID,
    },
    runtime_type: TASK_RUNTIME_LOCAL_PC,
    agent_task_param: {
      runtime_type: TASK_RUNTIME_LOCAL_PC,
      // The name the client registered its local runtime under. Falling back to
      // the hostname keeps the captured shape on a machine where the client has
      // never opened 工作任务 (and so has no registration key to read).
      device_name: registeredDeviceName() ?? hostname(),
      /**
       * The workspace's FOLDER NAME, not its path.
       *
       * The capture shows it as the LAST segment of the workspace
       * (`"folder_name":"dsh-plugins"` for `…\dsh-plugins`), empty when the
       * workspace has no folder of its own (`"folder_name":""` for the
       * client's own `new-chat` directory).
       */
      folder_name: basename(workspace),
      workspace,
      local_device_id: clientParam('device_id'),
      local_app_id: clientParam('aid'),
      sandbox_auth_type: TASK_SANDBOX_AUTH_ALLOW_ALL,
    },
    /**
     * `server_do_compare: true` — the client asks the server to compare this
     * envelope against its own view of the environment.
     *
     * The captured real client sends it on EVERY task request. The plain-chat
     * path of this plugin already sent it ({@link buildChatBody}); the task
     * path did not, so the two paths disagreed about the same field.
     */
    server_do_compare: true,
    ...(taskInputJson !== undefined
      ? { task_input_json: taskInputJson }
      : {}),
  }
}

/**
 * `task_input_json` — the structured envelope a task turn carries.
 *
 * THIS IS WHERE THE NON-USER CONTEXT GOES. The chat path has only one
 * `text_block`, so DSH's system prompt, skill catalogue and connector list had to
 * be flattened into it — which is why the Doubao client's message box showed the
 * whole harness instead of the sentence the user typed. A task turn has a proper
 * field for that material, so the message stays exactly what the human wrote.
 *
 * SHAPE FROM THE CAPTURED CLIENT (2026-11-25 / 2026-11-26):
 *   {"agents_md":{"files":[],"state":2},"schema_version":1,
 *    "home_dir":"C:\\Users\\乐幻","project_context":{...},
 *    "pwsh_version":"7.6.4","localConnectors":[]}
 *
 * EXACTLY SIX KEYS. The real client sends no `text` and no `skills` here: the
 * user's own sentence travels in `messages[].content_block[].content.text_block`
 * (verified in the capture — `block_type: 10000`, the user's words verbatim),
 * and the skill list is carried by the server's own skill machinery. An earlier
 * build of this plugin put `text` and `skills` in here as well; both were
 * inventions, and `text` in particular duplicated the user's turn inside a
 * field the server does not read.
 *
 * `project_context` IS WHERE THE WORKSPACE IS DECLARED. The captured client,
 * pointed at a real project folder, sends:
 *
 *   {"project_id":"…","project_name":"dsh-plugins","projectUserRole":"owner",
 *    "folders":[{"folder_name":"dsh-plugins","path":"…\\dsh-plugins","is_primary":true}]}
 *
 * and when there is no project folder it sends `{}`. This plugin sends the
 * same shape for the session's own working directory — which is how Doubao
 * learns the project it is working in, and why it can answer "what is your
 * workspace" correctly.
 *
 * `schema_version: 1` and `agents_md.state: 2` are the client's own values and are
 * kept literal: they describe the wire protocol, not a preference. `home_dir`
 * and `pwsh_version` are read from THIS machine because the cloud plans against
 * them, and a wrong value would make the runtime look at a path that does not
 * exist.
 */
export function buildTaskInputJson(
  prompt: string,
  options: {
    /** DSH connectors available to this turn, by name. */
    connectors?: readonly string[]
    /** Skill names the host exposed, for the agent's own routing. */
    skills?: readonly string[]
    /**
     * The session's working directory — the project this task works in.
     *
     * Declared in `project_context.folders` the way the captured client
     * declares a project folder.
     */
    workspace?: string
    /**
     * Names of the tools THIS request can actually execute, mapped from the
     * server's task vocabulary to the host's (`Bash`→`pwsh`, `Read`→`read`, …).
     *
     * WHY A CONTEXT SECTION. The server-side agent has a FIXED tool vocabulary
     * (`Bash`, `computer_use_tool`, …) that does not adapt to what the host
     * declares. A tool it dispatches that nobody can run costs a full
     * dispatch→error→re-plan round trip — observed as 25 consecutive `NO MATCH`
     * `Bash` calls while the agent kept re-planning. Telling it up front what IS
     * runnable (and what is NOT) steers it to reachable tools on the first try.
     */
    runnableTools?: readonly string[]
    /** Server-side tools that cannot run here, named so the agent avoids them. */
    unavailableTools?: readonly string[]
  } = {},
): Record<string, unknown> {
  const sections: string[] = []
  if (options.runnableTools !== undefined && options.runnableTools.length > 0) {
    sections.push(
      '本机可执行的工具（调用这些名称）：'
      + options.runnableTools.join('、'),
    )
  }
  if (options.unavailableTools !== undefined && options.unavailableTools.length > 0) {
    sections.push(
      '本机无法执行的工具（不要调用，改用上面列出的工具达成同样目的）：'
      + options.unavailableTools.join('、'),
    )
  }
  const workspace = options.workspace
  const folderName = workspace === undefined ? '' : basename(workspace)
  return {
    agents_md: { files: [], state: 2 },
    schema_version: 1,
    home_dir: homedir(),
    /**
     * The project this task works in, in the captured client's own shape.
     *
     * The `folders` entry is the part that matters: it is where Doubao reads
     * the working directory from, and where it looks when it answers "what is
     * your workspace". `project_id` is not something this plugin can know (the
     * real client's id belongs to the Doubao client's own project registry), so
     * it is omitted rather than faked; the capture shows `project_id` absent
     * for a plain chat folder too.
     */
    project_context: workspace === undefined
      ? {}
      : {
          project_name: folderName,
          projectUserRole: 'owner',
          folders: [
            {
              folder_name: folderName,
              path: workspace,
              is_primary: true,
            },
          ],
          /**
           * The executable-tool guidance rides alongside the project facts.
           *
           * `project_context` is a free-form object in the capture, so a
           * `tool_availability` key does not fight any schema the server
           * validates. It is only present when there is something to say.
           */
          ...sections.length > 0 ? { tool_availability: sections.join('\n') } : {},
        },
    pwsh_version: '7.6.4',
    // Connector names, not credentials: the client sends `[]` when the user has
    // none, and a task agent reads this list to decide whether a connector-backed
    // step is possible at all.
    localConnectors: [...(options.connectors ?? [])],
  }
}

/**
 * Build the request body Doubao's chat endpoint expects.
 *
 * The model and the reasoning effort are each written at TWO locations, because
 * that is what the app does and what upstream reads. Writing only one is
 * silently ignored — the request succeeds and the answer comes from whatever
 * the server last used.
 *
 * `general_task_param` is deliberately absent: it carries the desktop app's
 * local sandbox and workspace paths, none of which apply to an external client,
 * and the endpoint has been observed answering correctly without it.
 */
/**
 * Add the 「生成图片：」 prefix that Doubao's image skill requires.
 *
 * The desktop app gets this for free: its `chat_ability.ability_param` carries
 * `reply_message_format: "生成图片：%s"`, which rewrites the outgoing text before
 * the request leaves. An external client has no such hook, so the same rewrite
 * happens here. Without it the server treats the turn as ordinary chat and
 * answers with prose instead of drawing.
 *
 * Deliberately ONLY the prefix: appending extra instructions makes Doubao read
 * them as part of the subject and drop the picture entirely (measured).
 */
export function withImagePrefix(prompt: string, options: ChatRequestOptions = {}): string {
  const isImageTurn = options.skill === 'imageGen' || options.modelKey === DOUBAO_IMAGE_MODEL_ID
  if (!isImageTurn) return prompt
  if (/^\s*(生成图片|生成一张|画一张|画个|绘制)/.test(prompt)) return prompt
  return `生成图片：${prompt}`
}

/**
 * Mode id the model picker groups by.
 *
 * The captured chat request carries "1" in BOTH `conversation_init_ext` and
 * `aggregate_params`, whereas 「工作任务」 models (`seed-lite-7b`, `5`, `9`)
 * carry "3". Grouped by whether the turn is a 工作任务 rather than by whether
 * the id is a catalog entry: a discovered task model needs "3" exactly like
 * 2.1 Pro does.
 *
 * Exported because the branch endpoint repeats this value in `ext.mode_id`.
 */
export function modeIdOf(options: ChatRequestOptions = {}): string {
  return (process.env.DSH_DOUBAO_MODE_ID ?? '').trim() || (taskModeEnabled(options) ? '3' : '1')
}

export function buildChatBody(prompt: string, options: ChatRequestOptions = {}) {
  prompt = withImagePrefix(prompt, options)
  const model = findDoubaoModel(options.modelKey)
  const level = findReasoningLevel(options.reasoningLevel)
  const task = taskModeEnabled(options)
  // A DISCOVERED 「工作任务」 model (a third-party `person-*` slug, say) is not in
  // the static catalog, so `isTaskModel` cannot recognise it; the shim resolves
  // that case from the live catalog and passes it down as `taskMode`.
  const taskModelSelected = isTaskModel(model.id) || options.taskMode === true
  /**
   * Deep-thinking toggle, for probing only.
   *
   * The captured ordinary turn sends `need_deep_think: 0`; the client's 深度思考
   * switch is what turns this on, and the value it sends there has NOT been
   * captured yet. `DSH_DOUBAO_DEEP_THINK=1` reproduces the old 10000+level shape
   * so the resulting stream can be inspected.
   *
   * In 「工作任务」 mode (`seed-lite-7b`, `5`, `9`), captured requests send `10001`.
   */
  const deepThink = options.deepThink === true ||
    (options.deepThink === undefined && process.env.DSH_DOUBAO_DEEP_THINK === '1')
  const needDeepThink = taskModelSelected && options.deepThink === undefined
    ? 10001
    : needDeepThinkValue(deepThink)
  /**
   * 2 = 普通对话, 1 = 「工作任务」.
   *
   * CDP-captured from the running client on 2026-10-22. This constant was the
   * bug: the plugin sent 1 for chat, so the server answered every turn as a work
   * task — `Agent-GeneralTask`, then `710010702` because the task runtime used
   * to be the desktop app's own CUA process. Task turns now complete through the
   * `tool_local` responder, which is why `TASK_AGENT_MODE` is safe to send.
   */
  const agentMode = options.agentMode ?? (task ? TASK_AGENT_MODE : CHAT_AGENT_MODE)
  const localMessageId = randomUUID()
  /**
   * Mode id the model picker groups by. The captured chat request carries "1" in
   * BOTH `conversation_init_ext` and `aggregate_params`, whereas 「工作任务」
   * models (`seed-lite-7b`, `5`, `9`) carry "3".
   */
  // Grouped by whether this turn is a 工作任务, not by whether the id is a catalog
  // entry: a discovered task model needs mode_id "3" exactly like 2.1 Pro does.
  const modeId = modeIdOf(options)
  /**
   * The client's own default for `general_task_param` on an ordinary turn.
   *
   * NOTE the shape: an OBJECT inside `option` and the same thing STRINGIFIED
   * inside `ext`. That asymmetry is the client's, not a mistake here.
   */
  const plainTaskParam = { server_do_compare: true }
  const taskParam = task
    ? buildGeneralTaskParam(
        localMessageId,
        taskWorkspaceOf(options),
        taskModelSelected ? prompt : undefined,
        options.taskToolAvailability,
      )
    : plainTaskParam
  const modelExtraParams: Record<string, string> = taskModelSelected
    ? {
        // Per-model override from the settings (`contextLimits`); without one the
        // captured client's literal "256k" is kept unchanged.
        input_token_limit: taskInputLimitFor(model.id),
        ...(model.id === 'seed-lite-7b' ? { reasoning_effort: levelIdOf(level.level) } : {}),
      }
    : {}

  return {
    messages: [
      {
        local_message_id: localMessageId,
        message_status: 0,
        content_block: [
          {
            block_type: 10000,
            block_id: randomUUID(),
            parent_id: '',
            meta_info: [],
            append_fields: [],
            content: {
              text_block: { text: prompt, icon_url: '', icon_url_dark: '', summary: '' },
              pc_event_block: '',
            },
          },
        ],
      },
    ],
    option: {
      send_message_scene: '',
      create_time_ms: Date.now(),
      collect_id: '',
      is_audio: false,
      answer_with_suggest: false,
      agent_mode: agentMode,
      tts_switch: false,
      // 0 on an ordinary turn. The level itself travels in `reasoning_effort`;
      // this is the (off) 深度思考 toggle, worth 10000+level when on.
      need_deep_think: needDeepThink,
      click_clear_context: false,
      from_suggest: false,
      is_regen: false,
      is_replace: false,
      is_from_click_option: false,
      is_from_click_softlink: false,
      disable_sse_cache: false,
      select_text_action: '',
      is_select_text: false,
      resend_for_regen: false,
      scene_type: 0,
      unique_key: randomUUID(),
      start_seq: 0,
      // A continuation reuses the server-side thread: `false` + the id it issued.
      // Anything else starts a new conversation.
      need_create_conversation: options.continueConversation !== true,
      conversation_init_option: { need_ack_conversation: true },
      /**
       * `conversation_mode` 真实客户端**每一轮都发**（普通聊天为 1，工作任务为 2）。
       *
       * 之前只在 task 分支发送，普通聊天完全不带这个字段 —— 而它参与 `a_bogus`
       * 的 body 摘要，缺了会让签名与"服务端期望的 body"对不上。实测补齐后
       * 请求从 `710022004`（风控拒绝）变成能进入业务处理。
       */
      conversation_mode: taskModelSelected && options.continueConversation !== true ? 2 : 1,
      /**
       * 来源渠道与排队状态。
       *
       * 这两个字段真实客户端每轮都带，且 `queue_client_state` 直接反映客户端对
       * 排队系统的认知（是否启用、队列是否为空、提交模式）。缺失它们会让请求
       * 看起来不像真实客户端 —— 实测这正是 `710022004` 的触发条件之一。
       */
      user_ug_source_info: {
        channel: 'desktopdaoliu_browser',
        landing_page_url: 'https://www.doubao.com/chat?channel=desktopdaoliu_browser&source=desktopdaoliu_browser',
        source: 'desktopdaoliu_browser',
        channel_v2: 'desktopdaoliu_browser',
        landing_page_url_v2: 'https://www.doubao.com/chat?channel=desktopdaoliu_browser&source=desktopdaoliu_browser',
        source_v2: 'desktopdaoliu_browser',
      },
      queue_client_state: {
        queue_enabled: false,
        queue_is_empty: true,
        queue_submit_mode: 2,
      },
      // The model and the mode are declared here as well as in `model_config`.
      // The captured request does both; the server reads this pair first.
      conversation_init_ext: {
        model_item_key: model.id,
        reasoning_effort: String(level.level),
        mode_id: modeId,
      },
      regen_query_id: [],
      edit_query_id: [],
      regen_instruction: '',
      no_replace_for_regen: false,
      message_from: 0,
      shared_app_name: '',
      shared_app_id: '',
      // Ask for incremental blocks so STREAM_CHUNK deltas actually arrive.
      sse_recv_event_options: { support_chunk_delta: true },
      support_lazy_fetch_stream: true,
      is_ai_playground: false,
      is_old_user: true,
      general_task_param: taskParam,
      recovery_option: {
        is_recovery: false,
        req_create_time_sec: Math.floor(Date.now() / 1000),
        append_sse_event_scene: 0,
      },
      message_storage_type: 0,
      related_deleted_message_ids: {},
      connector_info_list: [],
      model_config: {
        model_item_key: model.id,
        // Empty in the captured chat request; in 「工作任务」 mode, carries
        // `input_token_limit` (the captured client sends the literal "256k";
        // the settings' per-model `contextLimits` override replaces it) and
        // `reasoning_effort` for seed-lite-7b.
        model_extra_params: modelExtraParams,
        reasoning_effort: level.level,
      },
      aggregate_params: {
        mention_skill_list: '[]',
        mention_plugin_list: '[]',
        mention_ext: '[{}]',
        // The captured deep-think request carries "1" here while an ordinary turn
        // carries "". Without it the 10040 thinking block still appears in the
        // stream but stays empty (`deep_think_intention: "0"`), i.e. the server
        // opens the shell and skips the thinking.
        conversation_mode: taskModelSelected && options.continueConversation !== true
          ? '2'
          : deepThink
            ? '1'
            : '',
        mode_id: modeId,
        model_item_key: model.id,
        agent_mode: String(agentMode),
        reasoning_effort: String(level.level),
        provider_id: '',
      },
    },
    client_meta: {
      local_conversation_id: `local_${randomUUID()}`,
      conversation_id: options.conversationId ?? '',
      bot_id: DEFAULT_BOT_ID,
      last_section_id: '',
      last_message_index: null,
      // The client reports the permissions it holds; the server echoes them into
      // its own telemetry. Shape copied verbatim from the capture.
      local_permissions: [
        { permission_name: 'ACCESS_COARSE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_FINE_LOCATION', status: 1 },
        { permission_name: 'ACCESS_BACKGROUND_LOCATION', status: 1 },
      ],
    },
    user_context: [],
    ext: {
      agent_mode: String(agentMode),
      use_deep_think: String(needDeepThink),
      sub_conv_firstmet_type: '1',
      general_task_param: JSON.stringify(taskParam),
      collection_id: '',
      is_finish: '1',
      conversation_init_option: JSON.stringify({ need_ack_conversation: true }),
      commerce_credit_config_enable: '0',
      // The skill axis. Absent (or "0") is ordinary chat; `imageGen` turns the
      // reply into a creation block with generated images. A JSON STRING — the
      // client stringifies it the same way, and a nested object is a shape the
      // server never sees from the app.
      ...(() => {
        const encoded = inputSkillOf(options.skill)
        return encoded === undefined ? {} : { input_skill: encoded }
      })(),
    },
  }
}

/* ------------------------------------------------------------------ *
 * Stream parsing
 * ------------------------------------------------------------------ */

interface StreamFrame {
  id?: string
  event?: string
  data: string
}

/**
 * Parse ByteDance's three-line streaming frames out of a decoded text buffer.
 *
 * A frame is `id:` then `event:` then `data:` then a blank line. Standard SSE
 * also permits comment lines (`:`), so those are skipped. Returns the frames
 * plus whatever tail did not yet form a complete frame.
 */
export function parseFrames(buffer: string): { frames: StreamFrame[]; rest: string } {
  const frames: StreamFrame[] = []
  let rest = buffer
  // Consume complete blank-line-terminated blocks.
  while (true) {
    const boundary = rest.search(/\r?\n\r?\n/)
    if (boundary < 0) break
    const block = rest.slice(0, boundary)
    rest = rest.slice(boundary).replace(/^\r?\n\r?\n/, '')
    const frame: StreamFrame = { data: '' }
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon < 0 ? line : line.slice(0, colon)
      let value = colon < 0 ? '' : line.slice(colon + 1)
      if (value.startsWith(' ')) value = value.slice(1)
      if (field === 'id') frame.id = value
      else if (field === 'event') frame.event = value
      else if (field === 'data') dataLines.push(value)
    }
    if (dataLines.length > 0 || frame.event) {
      frame.data = dataLines.join('\n')
      frames.push(frame)
    }
  }
  return { frames, rest }
}

/**
 * Collect assistant text and routing metadata from a decoded frame payload.
 *
 * Doubao nests message content in several differently-shaped envelopes
 * depending on the event, so this walks any `text` field it finds rather than
 * assuming one fixed path.
 */
function harvestText(node: unknown, into: { out: string[] }): void {
  if (Array.isArray(node)) {
    for (const item of node) harvestText(item, into)
    return
  }
  if (node === null || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if ((key === 'text' || key === 'content' || key === 'delta') && typeof value === 'string') {
      into.out.push(value)
    } else {
      harvestText(value, into)
    }
  }
}

/**
 * Collect answer text and thinking text, separated by block ownership.
 *
 * A deep-think reply carries a `block_type: 10040` container (the visible
 * 「正在思考 / 已完成思考」 shell) and then streams the reasoning as ordinary
 * `block_type: 10000` blocks whose `parent_id` is that container's id. The shell
 * and its children both point at `Deep_Think.png`, but `parent_id` is the
 * reliable discriminator, so it is what this uses.
 *
 * Treating every `text` as answer text — what the previous revision did — mixes
 * the model's private reasoning into the reply the user sees.
 */
const PLACEHOLDER_THINKING_TITLE_RE =
  /^(?:正在思考(?:中)?|思考中|已(?:完成)?(?:深度)?思考(?:\s*[（(].*[)）])?|深度思考(?:中)?|思考完成|正在(?:生成图片|生图)|已完成(?:图片生成|生图)|thinking|thought)(?:[.。…]+)?$/i

function nonPlaceholderTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || PLACEHOLDER_THINKING_TITLE_RE.test(trimmed)) return undefined
  return trimmed
}

function trailingNewlineCount(text: string, fallback = 0): number {
  if (text === '') return fallback
  if (/(?:\r?\n){2}$/.test(text)) return 2
  if (/\r?\n$/.test(text)) return 1
  return 0
}

export interface BlockCollectState {
  thinkingIds: Set<string>
  /** Active target for id-less `CHUNK_DELTA` frames across SSE events. */
  activeTarget?: 'thinking' | 'answer'
  /** Last seen title per thinking block id. */
  lastTitles?: Map<string, string>
  /** Normalized thinking titles already emitted in this stream. */
  seenTitles?: Set<string>
  /** Last seen cumulative/snapshot `text_block.summary` per block id. */
  lastSummaries?: Map<string, string>
  /** True once full CoT `text_block.text` has appeared for a thinking block. */
  hasFullThinkingText?: boolean
  /** True when a `10040` thinking container or thinking content appeared. */
  sawThinkingBlock?: boolean
  hasEmittedThinking?: boolean
  trailingNewlines?: number
}

export function createBlockCollectState(): BlockCollectState {
  return {
    thinkingIds: new Set<string>(),
    lastTitles: new Map<string, string>(),
    seenTitles: new Set<string>(),
    lastSummaries: new Map<string, string>(),
    hasFullThinkingText: false,
    sawThinkingBlock: false,
    hasEmittedThinking: false,
    trailingNewlines: 2,
  }
}

function pushThinkingPiece(
  state: BlockCollectState,
  into: { thinking: string[] },
  piece: string,
  discrete: boolean,
): void {
  if (piece === '') return
  if (!discrete) {
    into.thinking.push(piece)
    state.hasEmittedThinking = true
    state.trailingNewlines = trailingNewlineCount(piece, state.trailingNewlines ?? 0)
    return
  }
  const nl = state.trailingNewlines ?? 0
  const prefix = !state.hasEmittedThinking ? '' : nl >= 2 ? '' : nl === 1 ? '\n' : '\n\n'
  const out = `${prefix}${piece}`
  into.thinking.push(out)
  state.hasEmittedThinking = true
  state.trailingNewlines = trailingNewlineCount(out, nl)
}

export function collectBlocks(
  node: unknown,
  into: { answer: string[]; thinking: string[]; images?: DoubaoImage[] },
  thinkingIdsOrState: Set<string> | BlockCollectState,
  depth = 0,
): void {
  const state: BlockCollectState = thinkingIdsOrState instanceof Set
    ? { thinkingIds: thinkingIdsOrState }
    : thinkingIdsOrState
  const thinkingIds = state.thinkingIds

  if (Array.isArray(node)) {
    for (const item of node) collectBlocks(item, into, state, depth)
    return
  }
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, unknown>

  const blockType = record.block_type
  if (typeof blockType === 'number') {
    const blockId = typeof record.block_id === 'string' && record.block_id !== ''
      ? record.block_id
      : undefined
    const parentId = typeof record.parent_id === 'string' ? record.parent_id : ''
    const isThinking = blockType === THINKING_BLOCK_TYPE ||
      (parentId !== '' && thinkingIds.has(parentId))

    if (blockType === THINKING_BLOCK_TYPE) {
      if (blockId !== undefined) thinkingIds.add(blockId)
    }

    // A creation block: `content.creation_block.creations[]`. Each creation
    // streams in pieces (first a placeholder with no URL, later the finished
    // one), so the same task id can arrive several times — the caller dedupes
    // by keeping the entries that actually carry a URL.
    if (blockType === CREATION_BLOCK_TYPE) {
      state.activeTarget = 'answer'
      if (into.images !== undefined) {
        const content = record.content as { creation_block?: { creations?: unknown } } | undefined
        const creations = content?.creation_block?.creations
        if (Array.isArray(creations)) {
          for (const raw of creations) {
            const image = toDoubaoImage(raw)
            if (image !== undefined) into.images.push(image)
          }
        }
      }
    }

    const content = record.content as {
      text_block?: { text?: unknown; summary?: unknown }
      thinking_block?: {
        streaming_title?: unknown
        finish_title?: unknown
        unfold_streaming_title?: unknown
        cot_ui_style?: unknown
        empty_disable_click?: unknown
      }
    } | undefined

    const thinkingBlock = content?.thinking_block
    const text = content?.text_block?.text
    const summary = content?.text_block?.summary

    if (isThinking) {
      if (
        thinkingBlock !== undefined &&
        typeof thinkingBlock === 'object' &&
        thinkingBlock !== null &&
        thinkingBlock.empty_disable_click !== true
      ) {
        const isSummaryStyle = thinkingBlock.cot_ui_style === 'summary'
        if (!state.hasFullThinkingText || isSummaryStyle) {
          const title = nonPlaceholderTitle(thinkingBlock.finish_title) ??
            nonPlaceholderTitle(thinkingBlock.unfold_streaming_title) ??
            nonPlaceholderTitle(thinkingBlock.streaming_title)
          if (title !== undefined) {
            state.sawThinkingBlock = true
            state.seenTitles ??= new Set<string>()
            state.lastTitles ??= new Map<string, string>()
            const titleKey = blockId ?? '__thinking_title__'
            if (!state.seenTitles.has(title) && state.lastTitles.get(titleKey) !== title) {
              state.seenTitles.add(title)
              state.lastTitles.set(titleKey, title)
              pushThinkingPiece(state, into, `${title}\n\n`, true)
            }
          }
        }
      }

      if (typeof text === 'string' && text !== '') {
        state.hasFullThinkingText = true
        state.sawThinkingBlock = true
        pushThinkingPiece(state, into, text, false)
      } else if (typeof summary === 'string' && summary.trim() !== '') {
        const trimmedSummary = summary.trim()
        if (!PLACEHOLDER_THINKING_TITLE_RE.test(trimmedSummary)) {
          state.sawThinkingBlock = true
          state.seenTitles ??= new Set<string>()
          state.lastSummaries ??= new Map<string, string>()
          const summaryKey = blockId ?? (parentId !== '' ? `${parentId}:summary` : '__thinking_summary__')
          const prev = state.lastSummaries.get(summaryKey) ?? ''
          if (prev === '' && state.seenTitles.has(trimmedSummary)) {
            state.lastSummaries.set(summaryKey, summary)
          } else if (summary !== prev) {
            state.lastSummaries.set(summaryKey, summary)
            if (prev !== '' && summary.startsWith(prev)) {
              const delta = summary.slice(prev.length)
              pushThinkingPiece(state, into, delta, false)
            } else {
              state.seenTitles.add(trimmedSummary)
              pushThinkingPiece(state, into, summary, true)
            }
          }
        }
      }

      if (typeof text === 'string' && text !== '' && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      } else if (blockType !== THINKING_BLOCK_TYPE && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      } else if (blockType === THINKING_BLOCK_TYPE && state.activeTarget === undefined && record.is_finish !== true) {
        state.activeTarget = 'thinking'
      }
    } else {
      if (typeof text === 'string' && text !== '') {
        into.answer.push(text)
      }
      if (content?.text_block !== undefined) {
        state.activeTarget = 'answer'
      }
    }
  } else if (
    typeof record.text === 'string' &&
    record.text !== '' &&
    !('content_block' in record) &&
    !('message' in record) &&
    (typeof record.id === 'string' || (depth === 0 && !('block_type' in record) && !('icon_url' in record)))
  ) {
    // `event: CHUNK_DELTA` frames carry incremental text as `{ text: "...", id: "<block_id>" }`
    // or `{ text: "..." }` without `id` (routed to the active block target).
    const isThinkingDelta = typeof record.id === 'string'
      ? thinkingIds.has(record.id)
      : state.activeTarget === 'thinking'
    if (isThinkingDelta) {
      state.sawThinkingBlock = true
      pushThinkingPiece(state, into, record.text, false)
    } else {
      into.answer.push(record.text)
    }
    return
  }

  for (const value of Object.values(record)) collectBlocks(value, into, state, depth + 1)
}

/**
 * Turn one `creations[]` entry into an image, or undefined when it carries no
 * usable URL yet (the placeholder stage).
 *
 * URL preference is original → preview → thumb: `image_ori` is the full-
 * resolution artefact, the others are watermarked/derivative variants the app
 * uses for lists and thumbnails.
 */
function toDoubaoImage(raw: unknown): DoubaoImage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const creation = raw as Record<string, unknown>
  const image = creation.image as Record<string, unknown> | undefined
  if (image === undefined) return undefined
  const pick = (key: string): { url: string; width?: unknown; height?: unknown } | undefined => {
    const value = image[key]
    if (typeof value !== 'object' || value === null) return undefined
    const url = (value as { url?: unknown }).url
    if (typeof url !== 'string' || url === '') return undefined
    return value as { url: string; width?: unknown; height?: unknown }
  }
  // IMAGEGEN_RAW_PATCH: image_ori 带 logo 水印；image_ori_raw 才是原图。
  const best = pick('image_ori_raw') ?? pick('image_ori') ?? pick('image_preview') ?? pick('image_thumb')
  if (best === undefined) return undefined
  const taskId = typeof creation.id === 'string' ? creation.id
    : typeof creation.id === 'number' ? String(creation.id) : undefined
  const out: DoubaoImage = { url: best.url }
  if (taskId !== undefined) out.taskId = taskId
  if (typeof image.key === 'string') out.key = image.key
  if (typeof best.width === 'number') out.width = best.width
  if (typeof best.height === 'number') out.height = best.height
  return out
}

/** Read the model identifier the server actually used for a reply. */
export function extractModel(payload: unknown): string | undefined {
  const seen = new Set<string>()
  const walk = (node: unknown): string | undefined => {
    if (node === null || typeof node !== 'object') return undefined
    if (Array.isArray(node)) {
      for (const item of node) {
        const found = walk(item)
        if (found) return found
      }
      return undefined
    }
    const record = node as Record<string, unknown>
    for (const key of ['model', 'model_name', 'model_id', 'llm_model_type', 'model_type']) {
      const value = record[key]
      if (typeof value === 'string' && value && !seen.has(value)) {
        seen.add(value)
        return value
      }
      if (typeof value === 'number' && value) {
        const text = String(value)
        if (!seen.has(text)) { seen.add(text); return text }
      }
    }
    for (const value of Object.values(record)) {
      const found = walk(value)
      if (found) return found
    }
    return undefined
  }
  return walk(payload)
}

/** True when the reply came from a reasoning-capable model. */
function extractThinking(payload: unknown): boolean {
  const record = payload as { message?: { ext?: unknown }; ext?: unknown } | null
  const ext = record?.message?.ext ?? record?.ext
  if (ext && typeof ext === 'object') {
    const useDeepThink = (ext as Record<string, unknown>).use_deep_think
    if (useDeepThink === '1' || useDeepThink === 1) return true
    if (typeof useDeepThink === 'string' && useDeepThink !== '' && useDeepThink !== '0') return true
  }
  return false
}

export interface StreamCallbacks {
  onText?: (delta: string) => void
  /** Private reasoning deltas (deep-think turns); never part of the answer. */
  onThinking?: (delta: string) => void
  onEvent?: (event: string) => void
}

/**
 * Local workspace HTTP responder for 「工作任务」 (`Agent-GeneralTask`) turns.
 *
 * When a task-mode turn starts with `option.unique_key = <U>`, the server's
 * `Agent-GeneralTask` dispatches sequential local workspace commands with
 * deterministic IDs: `${uniqueKey}:${device_id}:${aid}:message:${seq}` for
 * `seq = 0, 1, 2, ...`.
 *
 * CRITICAL: `POST /alice/office/tool_local/msg/ack` MUST be called with a
 * SINGLE `msg_id` (`{ msg_ids: [msgId] }`). If `msg_ids` contains any `seq`
 * that has not been created on the server yet, the entire `msg/ack` batch fails
 * with `710010702`. Polling one `seq` at a time and replying to `cmd_call`
 * (`command: 6003`, e.g. `local.workspace.apply`) via `upload_command_result`
 * + `msg/complete` until `agent_finished` (`command: 6004`) satisfies the server
 * runtime without requiring the Doubao desktop CUA process.
 */
export function unsupportedLocalTaskResult(inputObj: Record<string, unknown>, reason?: string): Record<string, unknown> {
  const error = reason ?? '本插件不会执行豆包任务通道发来的本地命令；请通过 DSH 声明的工作区工具执行。'
  const operations = Array.isArray(inputObj.operations) ? inputObj.operations : []
  return {
    request_id: typeof inputObj.request_id === 'string' ? inputObj.request_id : '',
    status: 'error',
    error_code: 'LOCAL_EXECUTION_UNAVAILABLE',
    error_msg: error,
    results: operations.map((entry: unknown) => {
      const op = entry !== null && typeof entry === 'object' && !Array.isArray(entry)
        ? entry as Record<string, unknown>
        : {}
      return {
        ...(typeof op.sequence === 'number' || typeof op.sequence === 'string' ? { sequence: op.sequence } : {}),
        ...(typeof op.id === 'string' ? { id: op.id } : {}),
        ...(typeof op.type === 'string' ? { type: op.type } : {}),
        ...(typeof op.path === 'string' ? { path: op.path } : {}),
        status: 'error',
        error_msg: error,
      }
    }),
  }
}

/**
 * Perform a task runtime's own workspace bookkeeping (session dirs, board,
 * trajectory log) inside the workspace this turn declared.
 *
 * Only `ensure_dir`, `ensure_file` and appends to files under the session
 * prefix are honoured; every path is resolved under the root and rejected if it
 * escapes it, so a crafted `..` cannot write outside the workspace. Anything
 * unrecognised fails rather than being silently reported as done.
 */
/**
 * Whether a `cmd_call` is the task runtime's own workspace bookkeeping.
 *
 * Judged by what the command touches, not by an exhaustive name list: the
 * runtime names these per target (init_agent_workspace,
 * append_workspace_trajectory_memory, write_workspace_board,
 * write_workspace_assignment_main, …) and a list silently misses the next one —
 * which is what turned a finished turn into a redispatch loop. A command is
 * bookkeeping when every path it writes stays inside the runtime's own
 * `.sessions/` prefix; anything reaching a real workspace path is real work and
 * must go through the DSH tool bridge instead.
 */
export function isTaskBookkeeping(commandName: string, input: Record<string, unknown>): boolean {
  const operations = Array.isArray(input.operations) ? input.operations : []
  if (operations.length === 0) return false
  const insideSessions = operations.every((operation) => {
    if (operation === null || typeof operation !== 'object' || Array.isArray(operation)) return false
    const path = (operation as Record<string, unknown>).path
    if (typeof path !== 'string') return false
    const normalized = path.split(String.fromCharCode(92)).join('/')
    return normalized === '.sessions' || normalized.startsWith('.sessions/')
  })
  if (!insideSessions) return false
  return commandName.startsWith('init_agent_workspace')
    || commandName.startsWith('append_workspace_trajectory_memory')
    || commandName.startsWith('write_workspace_')
    || commandName.includes('_workspace_')
}

export async function applyTaskBookkeeping(
  input: Record<string, unknown>,
  workspaceRoot?: string,
): Promise<{ ok: boolean; message: string }> {
  const root = workspaceRoot ?? process.env.DSH_DOUBAO_WORKSPACE ?? process.cwd()
  const operations = Array.isArray(input.operations) ? input.operations : []
  if (operations.length === 0) return { ok: true, message: 'no operations' }
  const resolveInside = (value: unknown): string | undefined => {
    if (typeof value !== 'string' || value === '' || value.includes(String.fromCharCode(0))) return undefined
    const normalized = value.split(String.fromCharCode(92)).join('/')
    if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return undefined
    if (normalized.split('/').some((part) => part === '..')) return undefined
    const absolute = join(root, normalized)
    const relative = relativeTo(root, absolute)
    if (relative.startsWith('..') || isAbsolute(relative)) return undefined
    return absolute
  }
  try {
    for (const entry of operations) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        return { ok: false, message: 'invalid operation entry' }
      }
      const operation = entry as Record<string, unknown>
      const target = resolveInside(operation.path)
      if (target === undefined) return { ok: false, message: 'path outside workspace' }
      const type = operation.type
      if (type === 'ensure_dir') await mkdir(target, { recursive: true })
      else if (type === 'ensure_file') {
        await mkdir(dirname(target), { recursive: true })
        await appendFile(target, '')
      } else if (type === 'write_file' || type === 'append_file') {
        if (typeof operation.content !== 'string') return { ok: false, message: 'missing content' }
        await mkdir(dirname(target), { recursive: true })
        if (type === 'append_file' || operation.mode === 'append') await appendFile(target, operation.content, 'utf8')
        else await writeFile(target, operation.content, 'utf8')
      } else {
        return { ok: false, message: 'unsupported bookkeeping operation' }
      }
    }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : 'bookkeeping failed' }
  }
  return { ok: true, message: 'ok' }
}

/**
 * POST to one of the `tool_local` endpoints.
 *
 * Shared by the in-turn responder and by the cross-request machinery, because
 * both must present the same identity and absorb the same rotated cookies — a
 * second identity here would be the mismatch that invites 710022004.
 */
async function postTaskJson(
  credentials: DoubaoCredentials,
  endpoint: string,
  payload: unknown,
  options: {
    signal?: AbortSignal | undefined
    desktopIdentity?: boolean
    referer?: string
    imShape?: boolean
    /** Additional request headers the captured client sends on this endpoint. */
    extraHeaders?: Record<string, string>
    /** Force `application/json; encoding=utf-8` on the desktop query shape. */
    jsonEncoding?: boolean
  } = {},
): Promise<Record<string, any> | undefined> {
  const url = options.imShape === true
    ? buildImQueryUrl(endpoint)
    : buildQueryUrl(endpoint, credentials.pairs.get('msToken'), null, options.desktopIdentity === true)
  const headers = buildHeaders(credentials, {
    /**
     * `; encoding=utf-8` IS REQUIRED on the IM endpoints.
     *
     * `application/json` alone answers HTTP 502 from the gateway while the
     * identical body with `application/json; encoding=utf-8` answers
     * `status_code: 0` — measured 2026-12-02 by sending both against one
     * live reply. The chat endpoint accepts either.
     */
    'content-type': options.imShape === true || options.jsonEncoding === true
      ? 'application/json; encoding=utf-8'
      : 'application/json',
    accept: 'application/json, text/plain, */*',
    ...(options.referer !== undefined ? { Referer: options.referer } : {}),
    ...(options.extraHeaders ?? {}),
  }, null)
  delete headers['last-event-id']
  const requestBody = JSON.stringify(payload)
  /** 调试抓包：DSH_DOUBAO_WIRE_CAPTURE=1 时把每个 task 请求/响应写到 JSONL。 */
  const wireCapture = process.env.DSH_DOUBAO_WIRE_CAPTURE === '1'
  const wirePath = process.env.DSH_DOUBAO_WIRE_CAPTURE_FILE ?? join(homedir(), '.dsh', 'doubao-wire-capture.jsonl')
  const wireStart = Date.now()
  if (wireCapture) {
    try {
      appendFileSync(wirePath, JSON.stringify({
        phase: 'request', t: wireStart, endpoint: new URL(url).pathname,
        query: url.slice(url.indexOf('?') + 1), body: requestBody,
      }) + '\n')
    } catch { /* capture must never break the request */ }
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: requestBody,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  })
  absorbSetCookies(res.headers)
  const text = await res.text()
  if (wireCapture) {
    try {
      appendFileSync(wirePath, JSON.stringify({
        phase: 'response', t: Date.now(), ms: Date.now() - wireStart,
        endpoint: new URL(url).pathname,
        serverTiming: res.headers.get('server-timing'),
        text: text.slice(0, 4000),
      }) + '\n')
    } catch { /* ignore */ }
  }
  if (!res.ok) throw new Error(`Doubao task endpoint failed with HTTP ${res.status}`)
  return JSON.parse(text) as Record<string, any>
}

/**
 * Query string for the IM endpoints (`/im/*`).
 *
 * NOT the chat shape. The captured `break_stream_msg` request carries
 * `os`, `doubao_pc_version` and `runtime`, and does NOT carry
 * `device_id` / `tea_uuid` / `web_id` / `fp` / `tz_name`. Sending the chat
 * shape answered HTTP 502 from the gateway (measured 2026-12-02); this exact
 * shape answers `status_code: 0`.
 */
function buildImQueryUrl(endpoint: string): string {
  const params = new URLSearchParams({
    version_code: '20800',
    language: 'zh',
    device_platform: 'web',
    doubao_device_platform: 'desktop',
    aid: '582478',
    os: 'windows',
    real_aid: '582478',
    pkg_type: 'release_version',
    pc_version: DOUBAO_VERSION,
    doubao_pc_version: DOUBAO_VERSION,
    region: 'CN',
    sys_region: 'CN',
    samantha_web: '1',
    web_platform: 'desktop',
    'use-olympus-account': '1',
    runtime: 'web',
    runtime_version: RUNTIME_VERSION,
    client_platform: 'pc_client',
    chromium_version: CHROMIUM_VERSION,
    channel: 'win',
  })
  return `${endpoint}?${params.toString()}`
}

/** The IM endpoint that interrupts a running reply (cmd 2240). */
const BREAK_STREAM_ENDPOINT = 'https://www.doubao.com/im/message/break_stream_msg'

/**
 * Tell Doubao to STOP the running reply.
 *
 * WHY THIS EXISTS. Cancelling our own fetch closes OUR side of the socket; the
 * server keeps generating, and its agent keeps dispatching tools into a
 * conversation nobody is reading. The user then sees Doubao "still working"
 * after they pressed stop in DSH.
 *
 * The Doubao client stops a reply through the IM protocol, NOT by dropping the
 * SSE connection: `POST /im/message/break_stream_msg` with `cmd: 2240` and
 * `break_reason: 7` (measured 2026-12-01 from a capture of the real Stop
 * button — telemetry calls it `click_break_button`). There is no
 * `/chat/stop`, `/chat/abort` or `/chat/cancel` endpoint.
 *
 * Best-effort by design: a failed break must not turn a user cancellation into
 * an error, and the server also ends the reply on its own when the stream ends.
 */
export interface BreakStreamResult {
  /** True when the server acknowledged with `status_code: 0`. */
  ok: boolean
  /** Raw HTTP status, for diagnosis. */
  httpStatus?: number
  /** The server's own `status_code` / `status_desc`, when it answered. */
  statusCode?: number
  statusDesc?: string
  /** Transport or parse failure text. */
  error?: string
}

/**
 * Tell Doubao to STOP the running reply.
 *
 * WHY THIS EXISTS. Cancelling our own fetch closes OUR side of the socket; the
 * server keeps generating, and its agent keeps dispatching tools into a
 * conversation nobody is reading. The user then sees Doubao "still working"
 * after they pressed stop in DSH.
 *
 * The Doubao client stops a reply through the IM protocol, NOT by dropping the
 * SSE connection: `POST /im/message/break_stream_msg` with `cmd: 2240` and
 * `break_reason: 7` (measured from captures of the real Stop button).
 *
 * Returns the server's actual answer rather than a bare boolean: a silent
 * `false` is indistinguishable from a transport error, and that ambiguity is
 * what made this path look "wired" while never working.
 */
export async function breakStreamMessageDetailed(
  credentials: DoubaoCredentials,
  options: { conversationId: string; replyMessageId: string },
): Promise<BreakStreamResult> {
  if (options.conversationId === '' || options.replyMessageId === '') {
    return { ok: false, error: 'missing conversationId or replyMessageId' }
  }
  const payload = {
    cmd: 2240,
    uplink_body: {
      break_stream_msg_uplink_body: {
        reply_msg_id: options.replyMessageId,
        message_id: '',
        conversation_id: options.conversationId,
        conversation_type: 3,
        // 7 = the user pressed the Stop button (the client's own value).
        break_reason: 7,
      },
    },
    sequence_id: randomUUID(),
    channel: 2,
    version: '1',
  }
  try {
    /**
     * The IM endpoint wants the WEB referer, not the desktop one.
     *
     * `buildHeaders` defaults to `chrome://doubao-chat/` (right for the chat SSE
     * and for `tool_local`), but `break_stream_msg` answered HTTP 502 with it —
     * measured 2026-12-02 against a real task. The captured Stop-button request
     * carries `https://www.doubao.com/`, so this call overrides just that header.
     */
    const response = await postTaskJson(credentials, BREAK_STREAM_ENDPOINT, payload, {
      desktopIdentity: true,
      referer: 'https://www.doubao.com/',
      imShape: true,
    })
    const statusCode = typeof response?.status_code === 'number' ? response.status_code : undefined
    const statusDesc = typeof response?.status_desc === 'string' ? response.status_desc : undefined
    return {
      ok: statusCode === 0,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(statusDesc !== undefined ? { statusDesc } : {}),
    }
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? String(error) }
  }
}

/** Boolean convenience wrapper; see {@link breakStreamMessageDetailed}. */
export async function breakStreamMessage(
  credentials: DoubaoCredentials,
  options: { conversationId: string; replyMessageId: string },
): Promise<boolean> {
  return (await breakStreamMessageDetailed(credentials, options)).ok
}

/* ------------------------------------------------------------------ *
 * Conversation branches (「分支」)
 * ------------------------------------------------------------------ */

/** The IM endpoint that creates a conversation — including a fork of one. */
export const CREATE_CONVERSATION_ENDPOINT = 'https://www.doubao.com/im/conversation/create'
/** The IM endpoint that reads one conversation's message chain. */
export const CHAIN_SINGLE_ENDPOINT = 'https://www.doubao.com/im/chain/single'

export interface BranchCreateResult {
  /** True when the server answered `status_code: 0` AND named a new conversation. */
  ok: boolean
  /** The branch conversation's id — what the next turn continues. */
  conversationId?: string
  /** Lineage the server echoed in `extra`, for verification and logs. */
  forkFromConversationId?: string
  forkSourceMessageId?: string
  forkSeq?: string
  statusCode?: number
  statusDesc?: string
  error?: string
}

/** `extra` on a conversation is a JSON STRING, not an object; parse defensively. */
function parseConversationExtra(value: unknown): Record<string, unknown> {
  if (typeof value !== 'string' || value === '') return {}
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
  } catch {
    return {}
  }
}

/**
 * Create a BRANCH of an existing Doubao conversation.
 *
 * Mirrors the desktop client's 「分支」 button, captured end-to-end in
 * `docs/豆包分支_解析结果/031_…im_conversation_create`: cmd 1100 with a
 * `create_conv_uplink_body` naming the source conversation and the last message
 * the branch inherits. The server answers with a NEW conversation id whose
 * history already contains everything up to that message, so the following
 * `/chat/completion` continues the branch with a plain delta.
 *
 * The request URL/headers copy that capture: the DESKTOP query shape (the IM
 * endpoints are also served on it, and it carries the `device_id` the account
 * is bound to), `application/json; encoding=utf-8`, and the web Referer.
 *
 * Best-effort by design: a failed branch must not fail the turn — the caller
 * falls back to a fresh conversation, which is what the plugin did before this
 * feature existed.
 */
export async function createBranchConversationDetailed(
  credentials: DoubaoCredentials,
  input: BranchCreateInput,
): Promise<BranchCreateResult> {
  if (input.sourceConversationId === '' || input.sourceMessageId === '') {
    return { ok: false, error: 'missing sourceConversationId or sourceMessageId' }
  }
  try {
    const response = await postTaskJson(
      credentials,
      CREATE_CONVERSATION_ENDPOINT,
      buildBranchCreateBody(input),
      {
        desktopIdentity: true,
        referer: 'https://www.doubao.com/',
        jsonEncoding: true,
      },
    )
    const statusCode = typeof response?.status_code === 'number' ? response.status_code : undefined
    const statusDesc = typeof response?.status_desc === 'string' ? response.status_desc : undefined
    const info = response?.downlink_body?.create_conv_downlink_body?.conversation_info as
      | Record<string, unknown>
      | undefined
    const conversationId = typeof info?.conversation_id === 'string' ? info.conversation_id : undefined
    const extra = parseConversationExtra(info?.extra)
    const asString = (value: unknown): string | undefined =>
      typeof value === 'string' && value !== '' ? value : undefined
    return {
      ok: statusCode === 0 && conversationId !== undefined,
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(asString(extra.fork_from_conversation_id) !== undefined
        ? { forkFromConversationId: asString(extra.fork_from_conversation_id)! }
        : {}),
      ...(asString(extra.source_message_id) !== undefined
        ? { forkSourceMessageId: asString(extra.source_message_id)! }
        : {}),
      ...(asString(extra.fork_seq) !== undefined ? { forkSeq: asString(extra.fork_seq)! } : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(statusDesc !== undefined ? { statusDesc } : {}),
      ...(conversationId === undefined ? { error: 'branch response carried no conversation_id' } : {}),
    }
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? String(error) }
  }
}

export interface ConversationTailResult {
  ok: boolean
  /** Highest `index_in_conv` message id — the message a branch should fork at. */
  lastMessageId?: string
  /** Every message id read, oldest first. */
  messageIds?: string[]
  error?: string
}

/**
 * Read the TAIL of a conversation's message chain.
 *
 * Used when no turn id was recorded for a fork point (the parent predates this
 * feature, or the host restarted): `im/chain/single` with `anchor_index` at the
 * maximum 64-bit value and `direction: 1` returns the newest messages, and the
 * highest `index_in_conv` is exactly the message the client's own 「分支」
 * button would copy up to.
 */
export async function fetchConversationTail(
  credentials: DoubaoCredentials,
  conversationId: string,
  limit = 20,
): Promise<ConversationTailResult> {
  if (conversationId === '') return { ok: false, error: 'missing conversationId' }
  const payload = {
    cmd: 3100,
    uplink_body: {
      pull_singe_chain_uplink_body: {
        conversation_id: conversationId,
        // The captured client sends 9007199254740991 (2^53-1), not -1.
        anchor_index: 9007199254740991,
        conversation_type: 3,
        direction: 1,
        limit,
        ext: {},
        filter: { index_list: [] },
        evaluate_ab_params: '',
        evaluate_common_params: '',
        option: { lazy_load_strategy: 0 },
      },
    },
    sequence_id: randomUUID(),
    channel: 2,
    version: '1',
  }
  try {
    const response = await postTaskJson(credentials, CHAIN_SINGLE_ENDPOINT, payload, {
      desktopIdentity: true,
      referer: 'https://www.doubao.com/',
      jsonEncoding: true,
    })
    const messages = response?.downlink_body?.pull_singe_chain_downlink_body?.messages as unknown
    if (!Array.isArray(messages)) return { ok: false, error: 'chain response carried no messages' }
    const rows = messages
      .filter((row): row is Record<string, unknown> => row !== null && typeof row === 'object')
      .map((row) => ({
        id: typeof row.message_id === 'string' ? row.message_id : '',
        index: Number.parseInt(String(row.index_in_conv ?? ''), 10),
      }))
      .filter((row) => row.id !== '' && Number.isFinite(row.index))
      .sort((a, b) => a.index - b.index)
    if (rows.length === 0) return { ok: false, error: 'chain response carried no usable message ids' }
    return {
      ok: true,
      lastMessageId: rows[rows.length - 1]!.id,
      messageIds: rows.map((row) => row.id),
    }
  } catch (error) {
    return { ok: false, error: (error as Error)?.message ?? String(error) }
  }
}

/** Endpoint serving a conversation's own (server-side) title. */
const CONVERSATION_INFO_ENDPOINT = 'https://www.doubao.com/im/conversation/info'

/**
 * Read the conversation name Doubao itself stores for `conversationId`.
 *
 * 「工作任务」 keeps its context server-side, keyed by conversation id — including
 * the conversation name the Doubao client shows. DSH generates its OWN session
 * title through a separate LLM call, which costs quota and produces a different
 * label. This helper reads the authoritative name through the same lightweight
 * `im/conversation/info` (cmd 1110) call the Doubao desktop client makes, so DSH
 * can use the name the user already sees.
 *
 * Best-effort: returns `undefined` on any failure so the caller falls back to
 * DSH's own title generation rather than breaking a session.
 */
export async function fetchConversationName(
  credentials: DoubaoCredentials,
  conversationId: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (conversationId === '') return undefined
  try {
    const payload = {
      cmd: 1110,
      uplink_body: {
        get_conv_info_uplink_body: {
          conversation_id: conversationId,
          bot_id: '',
          ext: { cold_start: 'true' },
          conversation_type: 3,
          option: { need_bot_info: true },
        },
      },
      sequence_id: randomUUID(),
      channel: 2,
      version: '1',
    }
    const response = await postTaskJson(credentials, CONVERSATION_INFO_ENDPOINT, payload, {
      signal,
      desktopIdentity: true,
    })
    const name = response?.downlink_body?.get_conv_info_downlink_body?.conversation_info?.name
    return typeof name === 'string' && name.trim() !== '' ? name.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Post a finished tool result upstream, out of band.
 *
 * This is the half of the cycle that makes DSH execution possible: the tool runs
 * in the HOST, and its output is delivered to the waiting task agent here,
 * without any chat message being created. Verified against a real turn
 * (2026-11-26): the chat stream can be closed entirely and these posts still
 * advance the task, each returning `code: 0`.
 */
/**
 * 构造真实桌面客户端上传工具结果时携带的 `structured_result`。
 *
 * 抓包实证（docs/豆包工作抓包_解析结果/478|484|527|541|556_POST）：
 *   {
 *     "data": { "bash_success_exited": { "exit_code": 0, "stdout": "<命令输出>" } },
 *     "is_success": true,
 *     "scene": "bash.success.exited",
 *     "tool_call": { "id": "...", "name": "Bash" }
 *   }
 * 服务端用这个字段判断工具确实执行成功并继续下发下一个 tool_call。旧实现
 * 传 `{}`，服务端把结果当成不完整，于是提前 agent_finished —— 长任务卡住
 * 的根因。
 */
function buildStructuredToolResult(params: {
  toolCallId: string
  toolName: string
  text: string
  isError: boolean
}): Record<string, unknown> {
  const toolCall = { id: params.toolCallId, name: params.toolName }
  const isBash = params.toolName.toLowerCase() === 'bash'
  if (isBash) {
    /**
     * 抓包实证（478_POST）的精确形态：
     *   content[0].text = "Command '<脚本>' exited with code 0. stdout: <纯输出>"
     *   structured_result.data.bash_success_exited.stdout = "<纯输出>"
     *     = content text 中 "exited with code N. stdout: " 之后的部分
     * 所以 structured stdout 必须**切掉命令回显前缀**，不能把整个 text 塞进去。
     * DSH 的 pwsh 结果也可能没有这个前缀（纯输出），此时整段就是 stdout。
     */
    const marker = /exited with code\s*(\d+)\.\s*stdout:\s*/i.exec(params.text)
    const stdout = marker !== null
      ? params.text.slice(marker.index + marker[0].length)
      : params.text
    const exitMatch = /(?:exited with code|exit[_ ]?code[:=]?)\s*(\d+)/i.exec(params.text)
    const exitCode = params.isError ? 1 : (exitMatch?.[1] !== undefined ? Number(exitMatch[1]) : 0)
    return {
      data: { bash_success_exited: { exit_code: exitCode, stdout } },
      is_success: !params.isError,
      scene: params.isError ? 'bash.error.exited' : 'bash.success.exited',
      tool_call: toolCall,
    }
  }
  // 其它工具（Read/Write/Edit/Glob/Grep）：抓包没有样本，用通用 success 形态，
  // 至少让 is_success / tool_call 有正确的值，避免服务端当成空结果。
  return {
    data: { tool_result: { content: params.text } },
    is_success: !params.isError,
    scene: params.isError ? 'tool.error' : 'tool.success',
    tool_call: toolCall,
  }
}

export async function submitTaskToolResult(
  credentials: DoubaoCredentials,
  params: {
    uniqueKey: string
    msgSeq: number
    sandboxId: string
    toolCallId: string
    toolName: string
    text: string
    isError: boolean
  },
): Promise<{ ok: boolean; detail: string }> {
  // The device/app ids are read HERE, from the same resolver `runTaskTurn` uses:
  // a caller-supplied id could disagree with the one the task was opened under,
  // and the message id would then name a message the server never created.
  const deviceId = clientParam('device_id')
  const aid = clientParam('aid')
  const msgId = `${params.uniqueKey}:${deviceId}:${aid}:message:${params.msgSeq}`
  try {
    const uploaded = await postTaskJson(credentials, TOOL_LOCAL_UPLOAD_TOOL_CALL_ENDPOINT, {
      sandbox_id: params.sandboxId,
      device_id: deviceId,
      tool_result: {
        id: params.toolCallId,
        name: params.toolName,
        isError: params.isError,
        // Same envelope the desktop client sends: one text block.
        content: [{ type: 'text', text: params.text }],
        structured_result: buildStructuredToolResult(params),
      },
    }, { desktopIdentity: true })
    if (uploaded?.code !== 0) {
      return { ok: false, detail: `upload rejected (code ${String(uploaded?.code)})` }
    }
    const completed = await postTaskJson(credentials, TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId }, { desktopIdentity: true })
    if (completed?.code !== 0) {
      return { ok: false, detail: `complete rejected (code ${String(completed?.code)})` }
    }
    return { ok: true, detail: 'reported' }
  } catch (error) {
    return { ok: false, detail: (error as Error).message }
  }
}

async function runToolLocalResponder(
  uniqueKey: string,
  credentials: DoubaoCredentials,
  isStreamDone: () => boolean,
  signal: AbortSignal | undefined,
  declaredTools: readonly InboundTool[],
  onToolCalls: (calls: EmulatedToolCall[]) => void,
  /**
   * Called instead of executing a `tool_call` in-process.
   *
   * The handler records which message is waiting on which tool, and which `seq`
   * to resume from. Nothing is executed here: DSH runs the tool and the result
   * arrives on the NEXT request (see `doubao-task-session.ts` for the cycle).
   */
  onToolHandoff: (handoff: {
    toolCallId: string
    toolName: string
    msgSeq: number
    sandboxId: string
    nextSeq: number
  }) => void,
  /** Starting `seq`. A resumed task continues where it stopped. */
  startSeq = 0,
): Promise<boolean> {
  let localOperationRejected = false
  // Same identity as the task turn that produced these calls: the session is a
  // web session, and a second identity here would be the same mismatch again.
  const postToolJson = (endpoint: string, payload: unknown): Promise<Record<string, any> | undefined> =>
    postTaskJson(credentials, endpoint, payload, { ...(signal !== undefined ? { signal } : {}) })

  let seq = startSeq
  let postStreamPolls = 0
  while (!signal?.aborted) {
    if (isStreamDone()) {
      if (seq === 0 || postStreamPolls >= 8) break
      postStreamPolls += 1
    }
    const msgId = `${uniqueKey}:${clientParam('device_id')}:${clientParam('aid')}:message:${seq}`
    let ack: Record<string, any> | undefined
    try {
      ack = await postToolJson(TOOL_LOCAL_ACK_ENDPOINT, { msg_ids: [msgId] })
    } catch {
      // If fetch fails or returns non-JSON (e.g. a stubbed unit-test fetch),
      // exit quietly so the caller's stream handling is unaffected.
      return localOperationRejected
    }
    const msg = ack?.code === 0 ? ack?.data?.msgs?.[0] : undefined
    if (msg !== undefined) {
      const cmdCall = msg?.body?.cmd_call
      /**
       * A REAL tool invocation — `Bash`, `Read`, … — not workspace bookkeeping.
       *
       * This branch is what makes the plugin an actual 工作任务 runtime instead of
       * only a workspace initializer. Its absence is why the desktop client had to
       * be running: `tool_call` went unanswered here, so the client (when alive)
       * picked it up, and with the client closed the turn simply hung.
       *
       * THE NAME IS THE WHOLE CONTRACT. The task agent names the tool the same way
       * the client's own tool surface does (`Bash`, `Read`, `Write`, …), and the
       * request that opened this turn declared the DSH tools available. So the
       * mapping is: find the declared DSH tool whose name matches, hand its
       * arguments through, and let the HOST execute it under its own permissions.
       * Anything unmatched is reported back as an error — never claimed as done.
       */
      const toolCall = msg?.body?.tool_call
      if (toolCall !== undefined) {
        const toolId = String(toolCall.id ?? '')
        const toolName = String(toolCall.name ?? '')
        let toolArgs: Record<string, unknown> = {}
        try {
          const parsedArgs = JSON.parse(toolCall.input ?? '{}') as unknown
          if (parsedArgs !== null && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
            toolArgs = parsedArgs as Record<string, unknown>
          }
        } catch {
          toolArgs = {}
        }
        const bridged = taskToolCallToDshCall(toolName, toolArgs, declaredTools)
        /**
         * HAND IT TO DSH. DO NOT RUN IT HERE.
         *
         * This is the whole point of the cross-request state machine. Measured
         * 2026-11-26: the chat stream and the `tool_local` channel are
         * INDEPENDENT — cancelling the stream the instant it opens does not stop
         * `tool_call` dispatch, and results post out of band with `code: 0`.
         *
         * So the plugin never needs to execute a tool mid-stream. It returns the
         * call to the host as an OpenAI `tool_calls` item, DSH runs it under its
         * own permissions/audit/confirmation, and the NEXT request arrives with a
         * `role: "tool"` message carrying the result. That result is posted to
         * `upload_tool_call_result` out of band and the poll resumes.
         *
         * WHY NOT EXECUTE IN-PROCESS (the previous revision did). It worked, but
         * it bypassed DSH's entire tool permission model: no user confirmation, no
         * audit trail, no `Bash` policy — only this plugin's own path check. A
         * provider that silently reads and writes the user's disk is not something
         * a plugin should ever be.
         *
         * A name no declared DSH tool matches is answered as an ERROR upstream, so
         * the task agent can adjust; it is never reported as done.
         */
        if (bridged === undefined) {
          const reason = `当前 DSH 请求没有声明与「${toolName}」匹配的工具，无法执行。`
          try {
            await postToolJson(TOOL_LOCAL_UPLOAD_TOOL_CALL_ENDPOINT, {
              sandbox_id: String(toolCall.agent_meta?.sandbox_id ?? ''),
              device_id: clientParam('device_id'),
              tool_result: {
                id: toolId,
                name: toolName,
                isError: true,
                content: [{ type: 'text', text: reason }],
                structured_result: {},
              },
            })
            await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
          } catch {
            return localOperationRejected
          }
          seq += 1
          continue
        }
        // Remember what we handed over, so the next request can recognise the
        // result that comes back and answer the right message id.
        onToolHandoff({
          toolCallId: toolId,
          toolName,
          msgSeq: seq,
          sandboxId: String(toolCall.agent_meta?.sandbox_id ?? ''),
          nextSeq: seq + 1,
        })
        onToolCalls([bridged])
        return true
      }
      const agentFinished = msg?.body?.agent_finished
      if (cmdCall !== undefined) {
        let inputObj: Record<string, any> = {}
        try {
          inputObj = JSON.parse(cmdCall.input ?? '{}') as Record<string, any>
        } catch {
          inputObj = {}
        }
        /**
         * Two kinds of command arrive here, and they must be treated differently.
         *
         * `init_agent_workspace` / `append_workspace_trajectory_memory` are the
         * task runtime's OWN bookkeeping: it creates its session directory, its
         * board and its trajectory log, then expects them to exist. These are not
         * DSH work, and handing them to DSH made the runtime answer "workspace not
         * ready" and dispatch the same command again — an endless loop that never
         * reached the user's actual request. The plugin performs them itself
         * against the workspace it declared, then answers success.
         */
        const commandName = String(cmdCall.id ?? '')
        /**
         * Recognise bookkeeping by what it DOES, not by an exhaustive list of
         * names. The runtime names these per target — init_agent_workspace,
         * append_workspace_trajectory_memory, write_workspace_board,
         * write_workspace_assignment_main, and more appear as the app evolves —
         * and a name list silently misses the next one, which is what turned a
         * finished turn into a redispatch loop. Anything that only touches the
         * runtime's own `.sessions/` prefix is bookkeeping; anything reaching a
         * real workspace path still goes through the DSH tool bridge below.
         */
        const bookkeeping = isTaskBookkeeping(commandName, inputObj)
        if (bookkeeping) {
          const outcome = await applyTaskBookkeeping(inputObj)
          try {
            const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
              device_id: clientParam('device_id'),
              command_result: { id: cmdCall.id, code: outcome.ok ? 0 : 1, message: outcome.message },
              workspace_apply_response: {
                request_id: inputObj.request_id,
                status: outcome.ok ? 'success' : 'failed',
                ...(outcome.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: outcome.message }),
                operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation: Record<string, unknown>, operation_index: number) => ({
                  operation_index,
                  ...(typeof operation.path === 'string' ? { path: operation.path } : {}),
                  status: outcome.ok ? 'success' : 'failed',
                  ...(outcome.ok ? {} : { error_code: 'WORKSPACE_BOOKKEEPING_FAILED', error_message: outcome.message }),
                })),
                workspace_ready: outcome.ok,
              },
            })
            if (uploaded?.code !== 0) return localOperationRejected
            const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
            if (completed?.code !== 0) return localOperationRejected
          } catch {
            return localOperationRejected
          }
          seq += 1
          continue
        }
        // This endpoint is not connected to DSH's workspace tools. Never tell the
        // remote task agent that a local operation succeeded when nothing ran.
        localOperationRejected = true
        const mapped = taskWorkspaceOperationsToDshCalls(inputObj, declaredTools)
        const handoffReason = mapped.reason ?? '操作已作为 DSH 工具调用转交；等待宿主执行结果。'
        if (mapped.calls.length === 0) {
          // Why a task turn ended in LOCAL_EXECUTION_UNAVAILABLE is otherwise
          // unanswerable: the payload is the server's, and the mapper's refusal
          // reason names only the category. Log both, plus what was declared.
          // Only on failure, so a healthy turn writes nothing.
          const line = '[task] command=' + String(cmdCall.id ?? '')
            + ' operations=' + JSON.stringify(inputObj.operations ?? [])
            + ' declared=' + JSON.stringify(declaredTools.map((tool) => tool.function?.name ?? ''))
            + ' reason=' + (mapped.reason ?? '(none)') + '\n'
          process.stderr.write(line)
          try {
            appendFileSync(join(homedir(), '.dsh', 'doubao-task.log'), line)
          } catch {
            /* diagnostics must never break the request */
          }
        }
        unsupportedLocalTaskResult(inputObj, handoffReason)
        try {
          const uploaded = await postToolJson(TOOL_LOCAL_UPLOAD_ENDPOINT, {
            device_id: clientParam('device_id'),
            command_result: { id: cmdCall.id, code: 1, message: handoffReason },
            workspace_apply_response: {
              request_id: inputObj.request_id,
              status: 'failed',
              error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
              error_message: handoffReason,
              operation_results: (Array.isArray(inputObj.operations) ? inputObj.operations : []).map((operation: Record<string, unknown>, operation_index: number) => ({
                operation_index,
                ...(typeof operation.path === 'string' ? { path: operation.path } : {}),
                status: 'failed',
                error_code: mapped.calls.length > 0 ? 'DSH_TOOL_HANDOFF' : 'DSH_TOOL_UNAVAILABLE',
                error_message: handoffReason,
              })),
              workspace_ready: false,
            },



          })
          if (uploaded?.code !== 0) return localOperationRejected
          const completed = await postToolJson(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
          if (completed?.code !== 0) return localOperationRejected
        } catch {
          return localOperationRejected
        }
        if (mapped.calls.length > 0) {
          onToolCalls(mapped.calls)
          return true
        }
        seq += 1
        continue
      }
      if (agentFinished !== undefined) {
        return localOperationRejected
      }
      seq += 1
      continue
    }
    await new Promise((resolve) => setTimeout(resolve, 180))
  }
  return localOperationRejected
}

/**
 * One attempt, no fallback. Split out so {@link streamChat} can retry a
 * task-mode call as plain chat when the task runtime is not attached.
 */
async function streamOnce(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
  } = {},
): Promise<DoubaoChatResult> {
  const credentials = options.credentials ?? loadDoubaoCredentials()
  if (!credentials.ok) {
    throw new DoubaoUpstreamError(
      credentials.reason ?? 'Doubao credentials unavailable.',
      undefined,
      false,
      // Not a network problem: no cookie means "sign in again", and telling the
      // user to check their connection sends them the wrong way.
      { kind: 'session_dead' },
    )
  }
  const missing = CORE_AUTH_COOKIE_NAMES.filter((name) => !credentials.pairs.get(name))
  if (missing.length > 0) {
    throw new DoubaoUpstreamError(
      `Doubao session cookies missing: ${missing.join(', ')}`,
      undefined,
      false,
      { kind: 'session_dead' },
    )
  }

  const msToken = credentials.pairs.get('msToken')
  const isTask = taskModeEnabled(options)
  // ONE identity, both modes.
  //
  // The session is a WEB session (QR login), so every request it authorises must
  // present the web identity — the frozen desktop one (`aid=582478`, a shared
  // device_id, `SamanthaDoubao/2.31.4`) is exactly the mismatch risk control
  // compared. Task turns used to keep the desktop identity on the theory that
  // task mode "belongs" to the desktop client, but the captured web query already
  // carries the same desktop-shaped fields (`doubao_pc_version`, `samantha_web=1`),
  // so the split bought no protocol safety — only a second, inconsistent
  // fingerprint for the same session.
  const identity = browserFingerprint()
  // Non-fatal, but never silent: a browser session presented with the desktop
  // identity is the mismatch that invites 710022004, and the fix is one command.
  if (!isTask && identity === null && !warnedMissingFingerprint) {
    warnedMissingFingerprint = true
    process.stderr.write('[identity] no web fingerprint; sending with the desktop identity — run: dsh-connect-doubao-doctor --fingerprint\n')
  }
  const unsignedUrl = buildQueryUrl(CHAT_ENDPOINT, msToken, identity, isTask)
  const headers = buildHeaders(credentials, { 'content-type': 'application/json' }, identity)
  const bodyObj = buildChatBody(prompt, options)
  const uniqueKey = bodyObj.option.unique_key
  const body = JSON.stringify(bodyObj)
  /**
   * `a_bogus` 请求签名。
   *
   * 豆包自 2026-12-02 起对 `/chat/completion` 强制校验这个参数：不带签名的请求
   * 在 ~300ms 内被 `710022004 rate limited` 拒绝，带签名则进入正常推理流程。
   * 关掉签名（或算法过期）在 DSH 侧的表现是 `EMPTY_RESPONSE` —— 风控在请求
   * 到达模型前就掐断了，上游"成功返回空内容"。
   *
   * 签名输入是**除 a_bogus 外**的全部 query（含 msToken）加上请求体原文，
   * 顺序不能变，`a_bogus` 必须排在最后。
   */
  const url = options.unsigned === true
    ? unsignedUrl
    : signUrl(unsignedUrl, body, {
        userAgent: headers['user-agent'] ?? headers['User-Agent'] ?? '',
        aid: Number(identity?.query?.aid ?? DOUBAO_SIGN_DEFAULTS.aid),
        pageId: DOUBAO_SIGN_DEFAULTS.pageId,
        sdkVersion: DOUBAO_SIGN_DEFAULTS.sdkVersion,
      })
  // Image turns and task turns keep their specialized channels. Ordinary chat
  // can use the official page itself, including its model selection and signing.
  const useBrowserRelay = !isTask
    && options.forceNode !== true
    && options.skill === undefined
    && options.modelKey !== DOUBAO_IMAGE_MODEL_ID
    && browserRelayEnabled()

  let response: Response
  try {
    response = useBrowserRelay
      ? await browserRelayChat(prompt, {
          ...(options.signal ? { signal: options.signal } : {}),
        })
      : await fetch(url, {
          method: 'POST',
          headers,
          body,
          ...(options.signal ? { signal: options.signal } : {}),
        })
  } catch (error) {
    // A caller abort is not a failure — let the AbortError through untouched so
    // the shim can tell "user cancelled" from "network broke".
    if (options.signal?.aborted) throw error
    throw new DoubaoUpstreamError(
      useBrowserRelay
        ? `官方浏览器转发失败：${(error as Error).message}`
        : `Doubao request did not reach the server: ${(error as Error).message}`,
      undefined,
      false,
      { transport: true },
    )
  }
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new DoubaoUpstreamError(
      `Doubao chat request failed with HTTP ${response.status}. ${detail.slice(0, 200)}`,
      undefined,
      false,
      { httpStatus: response.status },
    )
  }

  // Fold the server's credential refreshes back into our in-memory jar so the
  // next call stays authenticated.
  absorbSetCookies(response.headers)

  let streamDone = false
  let taskToolCalls: EmulatedToolCall[] = []
  let localOperationRejected = false
  /**
   * A 「工作任务」 NO LONGER RUNS ITS RESPONDER HERE.
   *
   * The task cycle needs to SUSPEND between DSH requests — hand a `tool_call` to
   * the host, then resume when the result comes back — which a function that
   * returns one response cannot express. It lives in {@link runTaskTurn} now, and
   * `streamChat` enters it before reaching this point. What remains here is the
   * plain-chat path, where the task fields are simply never set.
   */
  const responderPromise = Promise.resolve()

  let result: DoubaoChatResult | undefined
  let streamError: unknown
  try {
    result = await consumeStream(response, options.callbacks, {
      harvestNotifyText: isTask,
    })
  } catch (error) {
    streamError = error
  } finally {
    streamDone = true
    await responderPromise
  }
  if (localOperationRejected && taskToolCalls.length === 0) {
    throw new DoubaoUpstreamError(
      'LOCAL_EXECUTION_UNAVAILABLE: Doubao task mode requested a local operation, but this plugin did not execute it through DSH tools.',
      undefined,
      false,
      { kind: 'upstream' },
    )
  }
  if (streamError !== undefined) throw streamError
  if (result === undefined) throw new Error('Doubao stream ended without a result')
  return taskToolCalls.length > 0 ? { ...result, toolCalls: taskToolCalls } : result
}
/**
 * Conservative direct-Node request controls.
 *
 * These are deliberately NOT official Doubao limits. They exist to stop the
 * plugin itself from looking like an automation loop: one request at a time, a
 * quiet gap between attempts, and a persistent circuit breaker after 710022004.
 */
/**
 * 8s was chosen while the direct path still presented the DESKTOP identity with
 * web cookies, i.e. while every request was a candidate for a slider challenge.
 * With the captured web identity a plain turn costs ~1.7-4s of upstream time, so
 * the old gap made any second request in the same turn (title, summary, retry)
 * wait up to 8 seconds for no protection it still needed. 2s stays serialized and
 * slower than a human typing a follow-up.
 */
const DEFAULT_NODE_INTERVAL_MS = 2_000
const DEFAULT_RISK_COOLDOWN_MS = 60 * 60 * 1000
let nodeQueue: Promise<unknown> = Promise.resolve()
let lastNodeAttemptAt = 0

interface RiskCircuitState {
  until?: number
  updatedAt?: string
}

function envDuration(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : fallback
}

function riskStatePath(): string {
  return process.env.DSH_DOUBAO_RISK_STATE_PATH
    ?? join(homedir(), '.dsh', 'doubao-risk-circuit.json')
}

function readRiskState(): RiskCircuitState | undefined {
  try {
    return JSON.parse(readFileSync(riskStatePath(), 'utf8')) as RiskCircuitState
  } catch {
    return undefined
  }
}

function remainingRiskCooldown(): number {
  const until = readRiskState()?.until
  return typeof until === 'number' ? Math.max(0, until - Date.now()) : 0
}

function enforceRiskCircuit(): void {
  const remaining = remainingRiskCooldown()
  if (remaining <= 0) return
  const minutes = Math.max(1, Math.ceil(remaining / 60_000))
  process.stderr.write(`[circuit] blocked; ${minutes}m remaining\n`)
  throw new DoubaoUpstreamError(
    `豆包风控冷却中，约 ${minutes} 分钟后再试。本次没有向上游发送请求。`,
    CODE_RATE_LIMITED,
    true,
    { kind: 'rate_limited', local: true },
  )
}

function openRiskCircuit(error: unknown): void {
  if (!(error instanceof DoubaoUpstreamError) || error.code !== CODE_RATE_LIMITED) return
  const cooldownMs = envDuration('DSH_DOUBAO_RISK_COOLDOWN_MS', DEFAULT_RISK_COOLDOWN_MS)
  if (cooldownMs <= 0) return
  const path = riskStatePath()
  const until = Date.now() + cooldownMs
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify({ until, updatedAt: new Date().toISOString() }), 'utf8')
  process.stderr.write(`[circuit] opened for ${Math.ceil(cooldownMs / 60_000)}m after 710022004\n`)
}

/** Milliseconds left on the local risk cooldown (0 when it is not open). */
export function riskCircuitRemainingMs(): number {
  return remainingRiskCooldown()
}

/** Clear the local cooldown once a human has cleared the challenge upstream. */
export function clearRiskCircuit(): void {
  const path = riskStatePath()
  const state = readRiskState()
  if (state?.until === undefined || state.until <= 0) return
  writeFileSync(path, JSON.stringify({ until: 0, updatedAt: new Date().toISOString() }), 'utf8')
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const finish = (): void => {
      if (signal !== undefined) signal.removeEventListener('abort', aborted)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    const aborted = (): void => {
      clearTimeout(timer)
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      reject(error)
    }
    if (signal?.aborted === true) { aborted(); return }
    signal?.addEventListener('abort', aborted, { once: true })
  })
}

async function runNodeCall<T>(call: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const execute = async (): Promise<T> => {
    enforceRiskCircuit()
    const interval = envDuration('DSH_DOUBAO_MIN_INTERVAL_MS', DEFAULT_NODE_INTERVAL_MS)
    const waitMs = Math.max(0, lastNodeAttemptAt + interval - Date.now())
    if (waitMs > 0) {
      process.stderr.write(`[throttle] waiting ${waitMs}ms before the next Node request\n`)
      await delay(waitMs, signal)
    }
    enforceRiskCircuit()
    lastNodeAttemptAt = Date.now()
    try {
      const result = await call()
      clearRiskCircuit()
      return result
    } catch (error) {
      openRiskCircuit(error)
      throw error
    }
  }
  const run = nodeQueue.then(execute, execute)
  nodeQueue = run.catch(() => {})
  return run
}

/**
 * Stream one completion and return the assembled reply.
 *
 * Rejects with `DoubaoUpstreamError` when the server answers with a business
 * error frame — notably `710022004 rate limited`, which is risk control asking
 * for a slider CAPTCHA rather than an authentication failure.
 *
 * TASK MODE FALLBACK. Since 0.4.1 a task-mode turn is served by the
 * `tool_local` responder above, so it normally completes. This is now a
 * last-resort net: if the responder cannot satisfy the runtime (upstream change,
 * network failure), the server answers with `710010702 system error` instead of
 * a reply (verified: the stream still names `Agent-GeneralTask`, so the mode
 * itself was accepted). Rather than hand that placeholder to the user, the call
 * is retried ONCE as plain chat — and only when the failed attempt emitted no
 * text, so a fallback can never duplicate a partially streamed answer.
 */
export async function streamChat(
  prompt: string,
  options: ChatRequestOptions & {
    signal?: AbortSignal
    callbacks?: StreamCallbacks
    credentials?: DoubaoCredentials
  } = {},
): Promise<DoubaoChatResult> {
  let emittedText = false
  const wrapped: StreamCallbacks = {
    onText: (delta) => {
      if (delta) emittedText = true
      options.callbacks?.onText?.(delta)
    },
    // Forwarded, or the deep-think deltas die here: consumeStream emits them
    // through this wrapper, so omitting the field silently swallowed every
    // reasoning delta and `reasoning_content` was always empty.
    onThinking: (delta) => options.callbacks?.onThinking?.(delta),
    onEvent: (event) => options.callbacks?.onEvent?.(event),
  }
  const wanted = taskModeEnabled(options)
  /**
   * A 「工作任务」 goes through the suspendable cycle, not `streamOnce`.
   *
   * `streamOnce` returns ONE response: it cannot hand a tool to DSH and then be
   * re-entered with the result. {@link runTaskTurn} does exactly one leg of that
   * cycle per call, and the shim re-enters it on the next request.
   *
   * The caller supplies `taskState` when it already has a suspended task; on the
   * first leg the options carry nothing and a fresh unique key is minted here.
   */
  if (wanted && options.taskState !== undefined) {
    const credentials = options.credentials ?? loadDoubaoCredentials()
    if (!credentials.ok) {
      throw new DoubaoUpstreamError(
        credentials.reason ?? 'Doubao credentials unavailable.',
        undefined,
        false,
        { kind: 'session_dead' },
      )
    }
    const outcome = await runTaskTurn(credentials, prompt, options, options.taskState)
    trace('task', 'leg outcome', { textLen: String((outcome.text ?? '')).length, tools: outcome.toolCalls?.length ?? 0, toolSeq: outcome.toolSeq, nextSeq: outcome.nextSeq, serverToolName: outcome.serverToolName, sandboxId: outcome.sandboxId })
    const result: DoubaoChatResult = {
      text: outcome.text ?? '',
      // A task turn never produces generated images; the field is required by the
      // result shape, so it is stated explicitly rather than left absent.
      images: [],
      // The key the turn was actually opened under — a fresh turn adopts the one
      // `buildChatBody` minted, and the caller needs it to park the handoff.
      uniqueKey: outcome.uniqueKey,
      ...(outcome.toolSeq !== undefined ? { toolSeq: outcome.toolSeq } : {}),
      ...(outcome.nextSeq !== undefined ? { nextSeq: outcome.nextSeq } : {}),
      /**
       * Carry the live stream across the request boundary.
       *
       * These two fields are the reason a task can finish with an ANSWER instead
       * of an empty reply: the upstream turn stays open while DSH runs the tool,
       * and the final text is appended to the SAME stream. Dropping them here —
       * which is what happened, `[leg] parked=false` on every resume — made the
       * store park `undefined`, so the next leg re-requested instead of
       * reattaching and the answer was never read.
       */
      ...(outcome.parkedStream !== undefined ? { parkedStream: outcome.parkedStream } : {}),
      ...(outcome.parkedText !== undefined ? { parkedText: outcome.parkedText } : {}),
      ...(outcome.parkedState !== undefined ? { parkedState: outcome.parkedState } : {}),
      ...(outcome.emittedTextLen !== undefined ? { emittedTextLen: outcome.emittedTextLen } : {}),
      // The assistant reply handle, so a cancellation can interrupt the
      // SERVER rather than only closing our socket.
      ...(outcome.replyMessageId !== undefined && outcome.replyMessageId !== ''
        ? { replyMessageId: outcome.replyMessageId }
        : {}),
      ...(outcome.serverToolName !== undefined ? { serverToolName: outcome.serverToolName } : {}),
      ...(outcome.sandboxId !== undefined ? { sandboxId: outcome.sandboxId } : {}),
      ...(outcome.conversationId !== undefined ? { conversationId: outcome.conversationId } : {}),
      ...(outcome.reasoningText !== undefined ? { reasoningText: outcome.reasoningText } : {}),
      ...(outcome.toolCalls !== undefined ? { toolCalls: outcome.toolCalls } : {}),
      thinking: (outcome.reasoningText ?? '') !== '',
    }
    return result
  }
  const call = (taskMode: boolean): Promise<DoubaoChatResult> => {
    const execute = (): Promise<DoubaoChatResult> =>
      streamOnce(prompt, { ...options, callbacks: wrapped, taskMode })
    const useRelay = !taskMode
      && options.skill === undefined
      && options.modelKey !== DOUBAO_IMAGE_MODEL_ID
      && browserRelayEnabled()
    return useRelay ? execute() : runNodeCall(execute, options.signal)
  }
  try {
    return await call(wanted)
  } catch (error) {
    const taskRuntimeMissing = error instanceof DoubaoUpstreamError &&
      (error.code === CODE_TASK_RUNTIME_UNAVAILABLE || /agent_err_real_answer/.test(error.message))
    if (!wanted || !taskRuntimeMissing || emittedText) throw error
    return call(false)
  }
}

const renewals = new Map<string, string>()

/**
 * Drop every rotated cookie this module has absorbed.
 *
 * MUST be called together with `invalidateCredentialCache()`. The two caches
 * hold halves of one credential: the auth cache holds what was decrypted from
 * disk, and `renewals` holds what the server rotated onto us afterwards
 * (`x-ms-token`, `bd_sso_hi3jfd`). Clearing one without the other leaves the
 * stale half behind — after a credential refresh the freshly-read cookies
 * would immediately be overwritten by values from the previous session, and
 * the user would be told to sign in again for no real reason.
 */
export function invalidateRenewals(): void {
  renewals.clear()
}

/** Record rotated cookies (`x-ms-token`, `bd_sso_hi3jfd`) for the next request. */
function absorbSetCookies(headers: Headers): void {
  const msToken = headers.get('x-ms-token')
  if (msToken) renewals.set('msToken', msToken)
  const setCookie = headers.get('set-cookie')
  if (!setCookie) return
  for (const part of setCookie.split(/,\s*(?=[A-Za-z0-9_-]+=)/)) {
    const [pair] = part.split(';')
    if (!pair) continue
    const eq = pair.indexOf('=')
    if (eq <= 0) continue
    const name = pair.slice(0, eq).trim()
    const value = pair.slice(eq + 1).trim()
    if (name && value) renewals.set(name, value)
  }
}

/** Cookie header with any rotated values overlaid. Values never leave memory. */
export function applyRenewals(header: string): string {
  if (renewals.size === 0) return header
  const pairs = new Map<string, string>()
  for (const part of header.split(/;\s*/)) {
    const eq = part.indexOf('=')
    if (eq > 0) pairs.set(part.slice(0, eq).trim(), part.slice(eq + 1))
  }
  for (const [name, value] of renewals) pairs.set(name, value)
  return [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
}

async function consumeStream(
  response: Response,
  callbacks?: StreamCallbacks,
  options: { harvestNotifyText?: boolean } = {},
): Promise<DoubaoChatResult> {
  const reader = response.body?.getReader()
  if (!reader) throw new DoubaoUpstreamError('Doubao returned an empty response body.')
  const decoder = new TextDecoder()
  let buffer = ''
  const texts: string[] = []
  /** Text carried by STREAM_MSG_NOTIFY instead of by chunk deltas. */
  const notifyTexts: string[] = []
  /** Generated images, in arrival order (may repeat a task while it streams). */
  const images: DoubaoImage[] = []
  /** Private reasoning (deep-think turns), kept out of the answer. */
  const reasoningParts: string[] = []
  /** Shared per-stream state across `10040` / `10000` / `CHUNK_DELTA` frames. */
  const blockState = createBlockCollectState()
  let conversationId: string | undefined
  let messageId: string | undefined
  /**
   * The ASSISTANT reply's own id (`chat_id` in the server's ext), which is
   * what `break_stream_msg` must cite. `messageId` is the QUESTION id and is
   * the wrong handle for a break.
   */
  let replyMessageId: string | undefined
  let model: string | undefined
  let thinking = false
  let reasoningText: string | undefined
  let lastEventId: string | undefined
  let ended = false
  /**
   * Every event name seen, in arrival order (deduped).
   *
   * Task mode answers with a richer event vocabulary than chat, so an empty
   * completion is usually "the text lives in an event we do not harvest yet"
   * rather than "the server said nothing". Naming the events turns an opaque
   * failure into a next step.
   */
function toFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value !== 'string' || value.trim() === '') return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    /* best-effort telemetry parse */
  }
  return undefined
}

function parseContextWindowUsage(raw: unknown): DoubaoContextWindowUsage | undefined {
  const obj = parseJsonObject(raw)
  if (obj === undefined) return undefined
  const systemPrompt = toFiniteNumber(obj.system_prompt)
  const messages = toFiniteNumber(obj.messages)
  const skills = toFiniteNumber(obj.skills)
  const tools = toFiniteNumber(obj.tools)
  const totalWindowSize = toFiniteNumber(obj.total_window_size)
  if (
    systemPrompt === undefined &&
    messages === undefined &&
    skills === undefined &&
    tools === undefined &&
    totalWindowSize === undefined
  ) {
    return undefined
  }
  const s = Math.max(0, systemPrompt ?? 0)
  const m = Math.max(0, messages ?? 0)
  const k = Math.max(0, skills ?? 0)
  const t = Math.max(0, tools ?? 0)
  const w = Math.max(0, totalWindowSize ?? 0)
  return {
    systemPrompt: s,
    messages: m,
    skills: k,
    tools: t,
    totalWindowSize: w,
    totalUsed: s + m + k + t,
  }
}

function collectTelemetryFromExt(ext: unknown, target: DoubaoUpstreamTelemetry): void {
  const record = parseJsonObject(ext)
  if (record === undefined) return
  const contextWindow = parseContextWindowUsage(record.context_window_usage)
  if (contextWindow !== undefined) {
    target.contextWindowUsage = contextWindow
  }
  const teaCost = parseJsonObject(record.tea_tags_time_cost)
  if (teaCost !== undefined) {
    const ack = toFiniteNumber(teaCost.ack_cost_time)
    if (ack !== undefined && ack >= 0) target.ackCostMs = ack
    const firstPacket = toFiniteNumber(teaCost.first_packet_cost_time)
    if (firstPacket !== undefined && firstPacket >= 0) target.firstPacketCostMs = firstPacket
  }
  const finishTime = toFiniteNumber(record.finish_time_ms)
  if (finishTime !== undefined && finishTime >= 0) target.finishTimeMs = finishTime
  if (typeof record.finish_reason_chat === 'string' && record.finish_reason_chat !== '') {
    target.finishReasonChat = record.finish_reason_chat
  }
}

function collectTelemetry(payload: unknown, target: DoubaoUpstreamTelemetry): void {
  if (payload === null || typeof payload !== 'object') return
  const record = payload as {
    ext?: unknown
    content?: { ext?: unknown }
    message?: { ext?: unknown }
    patch_op?: Array<{ patch_value?: { ext?: unknown } }>
  }
  collectTelemetryFromExt(record.ext, target)
  collectTelemetryFromExt(record.content?.ext, target)
  collectTelemetryFromExt(record.message?.ext, target)
  if (Array.isArray(record.patch_op)) {
    for (const op of record.patch_op) {
      collectTelemetryFromExt(op?.patch_value?.ext, target)
    }
  }
}

  const events = new Set<string>()
  /** The agent that served this turn, when the server names one. */
  let intentionAgent: string | undefined
  /** Server-side timing & context window telemetry harvested across SSE frames. */
  const telemetry: DoubaoUpstreamTelemetry = {}
  /**
   * `expose_reason` of a task turn whose runtime was unreachable.
   *
   * Recorded instead of surfacing its placeholder text (「出了点问题，请稍后重试。」),
   * which reads like a transient glitch and hides the actual cause.
   */
  let taskAgentError: string | undefined

  const handle = (frame: StreamFrame): void => {
    const name = frame.event ?? ''
    if (name) events.add(name)
    // Task mode answers with frames chat mode never emits. Dump them on demand
    // rather than guessing which envelope carries the text.
    if (process.env.DSH_DOUBAO_DEBUG_FRAMES === '1' && frame.data) {
      process.stderr.write(`[frame ${name || '(none)'}] ${frame.data.slice(0, 1500)}\n`)
    }
    if (name && callbacks?.onEvent) callbacks.onEvent(name)
    if (frame.id) lastEventId = frame.id
    if (!frame.data) return

    let payload: unknown
    try {
      payload = JSON.parse(frame.data)
    } catch {
      return
    }
    collectTelemetry(payload, telemetry)

    if (name === 'STREAM_ERROR') {
      const record = payload as { error_code?: number; error_msg?: string }
      const code = record.error_code
      const message = record.error_msg ?? 'unknown stream error'
      const rateLimited = code === 710022004 || /rate limit/i.test(message)
      // Content moderation is a different stop than the slider: no retry will
      // clear it, and the user can actually fix the wording.
      if (isContentModerationNotice(message)) {
        throw new DoubaoUpstreamError(
          `豆包内容审核拦截了这条消息：${message}`,
          code,
          false,
          { kind: 'content_blocked' },
        )
      }
      throw new DoubaoUpstreamError(
        rateLimited
          ? '豆包请求触发风控（710022004）。请停止重试并等待风控缓解；如果豆包网页出现人机验证，请完成验证。插件无法绕过风控。'
          : `Doubao stream error ${code ?? '?'}: ${message}`,
        code,
        rateLimited,
      )
    }

    if (name === 'SSE_ACK') {
      const ack = payload as { query_list?: Array<{ question_id?: string }>; ack_client_meta?: { conversation_id?: string } }
      conversationId = ack.ack_client_meta?.conversation_id ?? conversationId
      messageId = ack.query_list?.[0]?.question_id ?? messageId
      return
    }

    if (name === 'FULL_MSG_NOTIFY' || name === 'STREAM_MSG_NOTIFY') {
      const record = payload as {
        message?: { message_id?: string; ext?: unknown; content?: unknown }
        content?: { ext?: unknown; content_block?: unknown }
        ext?: unknown
      }
      messageId = record.message?.message_id ?? messageId
      model = model ?? extractModel(payload)
      thinking = thinking || extractThinking(payload)

      const ext = (record.content?.ext ?? record.message?.ext ?? record.ext) as
        | Record<string, unknown>
        | undefined
      if (ext !== undefined && ext !== null && typeof ext === 'object') {
        // `chat_id` is the reply handle `break_stream_msg` needs.
        const chatId = ext.chat_id
        if (typeof chatId === 'string' && chatId !== '') replyMessageId = chatId
        const agent = ext.intention_agent_name
        if (typeof agent === 'string' && agent !== '') intentionAgent = agent
        const reason = ext.expose_reason
        if (typeof reason === 'string' && /agent_err_real_answer/.test(reason)) {
          taskAgentError = reason
        }
      }

      // Chat mode streams the answer as STREAM_CHUNK deltas; a TASK turn instead
      // delivers the whole reply in THIS frame's content_block. Harvest both and
      // decide afterwards which one was real (chunks win), so neither shape is
      // lost — and so an empty `texts` can no longer hide a reply that arrived
      // here instead.
      //
      // FULL_MSG_NOTIFY stays excluded: it carries the USER's own message, so
      // harvesting it would replay the prompt into the answer.
      if (name === 'STREAM_MSG_NOTIFY') {
        thinking = thinking || extractThinking(payload)
        const acc = { answer: [] as string[], thinking: [] as string[], images }
        collectBlocks(record.content?.content_block, acc, blockState)
        const joinedAccThinking = acc.thinking.join('')
        const priorThinking = reasoningParts.join('')
        const isDuplicateThinkingReplay = joinedAccThinking !== '' && priorThinking !== '' && joinedAccThinking === priorThinking
        if (!isDuplicateThinkingReplay) {
          for (const piece of acc.thinking) {
            if (!piece) continue
            reasoningParts.push(piece)
            if (callbacks?.onThinking) callbacks.onThinking(piece)
          }
        }
        for (const piece of acc.answer) {
          if (!piece) continue
          notifyTexts.push(piece)
          // Emitted live: this frame carries the OPENING of the reply, and the
          // chunk patches that follow are deltas appended after it.
          if (callbacks?.onText) callbacks.onText(piece)
        }
      }
      return
    }

    if (name === 'STREAM_CHUNK' || name === 'CHUNK_DELTA') {
      model = model ?? extractModel(payload)
      thinking = thinking || extractThinking(payload)
      const acc = { answer: [] as string[], thinking: [] as string[], images }
      collectBlocks(payload, acc, blockState)
      for (const piece of acc.thinking) {
        if (!piece) continue
        reasoningParts.push(piece)
        if (callbacks?.onThinking) callbacks.onThinking(piece)
      }
      for (const text of acc.answer) {
        if (!text) continue
        if (callbacks?.onText) callbacks.onText(text)
        texts.push(text)
      }
      return
    }

    if (name === 'SSE_REPLY_END') {
      ended = true
    }
  }

  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const { frames, rest } = parseFrames(buffer)
      buffer = rest
      for (const frame of frames) handle(frame)
      if (ended) break
    }
    // Flush the decoder and parse whatever trailing bytes are still buffered:
    // when the socket closes without a final blank line, the last frame was
    // left in `buffer` and dropped.
    const tail = decoder.decode()
    if (tail) {
      const { frames, rest } = parseFrames(buffer + tail)
      buffer = rest
      for (const frame of frames) handle(frame)
    }
  } finally {
    // Cancel before releasing: releasing the lock with the body still unread
    // leaves the connection (and the upstream turn) running to completion.
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }

  const chunkText = texts.join('')
  const notifyText = notifyTexts.join('')
  const raw = assembleReplyText(notifyText, chunkText)
  const text = stripPromptEcho(raw)
  if (taskAgentError !== undefined) {
    // Checked BEFORE the empty-completion branch: the placeholder text is
    // non-empty, so ordering it after would report a generic failure and lose
    // the one fact that matters — the task runtime was never reached.
    throw new DoubaoUpstreamError(
      `Doubao accepted the task but its executing runtime was unreachable ` +
      `(${taskAgentError}). The 「工作任务」 runtime is attached by the desktop ` +
      `client; without it the agent has nowhere to run.`,
      CODE_TASK_RUNTIME_UNAVAILABLE,
    )
  }
  // TERMINAL VERDICT.
  //
  // Only SSE_REPLY_END means the server finished this reply. A socket that
  // closes early (proxy reset, idle timeout, client gone) used to be treated as
  // success: the partial text was returned and the shim wrote
  // finish_reason:"stop" + [DONE], so a truncated answer looked complete.
  if (!ended) {
    const received = texts.join('').length + notifyTexts.join('').length
    throw new DoubaoUpstreamError(
      `Doubao closed the stream before the reply finished` +
        `${received > 0 ? ` after ${received} characters` : ''}; ` +
        `the answer is incomplete. Retry the turn.`,
      undefined,
      false,
      { truncated: true },
    )
  }

  // A creation streams the same task several times (placeholder → filled), so
  // collapse by URL and keep first-seen order.
  // The notice can also arrive as ordinary reply text. Returning it as the
  // answer would make the plugin look like it "replied" with a policy message
  // and would hide the one fact the user can act on.
  if (isContentModerationNotice(text)) {
    throw new DoubaoUpstreamError(
      `豆包内容审核拦截了这条消息：${text}`,
      undefined,
      false,
      { kind: 'content_blocked' },
    )
  }

  const uniqueImages = [...new Map(images.map((image) => [image.url, image])).values()]
  if (!text && uniqueImages.length === 0) {
    const seen = [...events]
    throw new DoubaoUpstreamError(
      `Doubao returned an empty completion` +
      `${lastEventId ? ` (last event id ${lastEventId})` : ''}` +
      `${seen.length > 0 ? `; events seen: ${seen.join(', ')}` : '; no events at all'}.`,
    )
  }
  return {
    text,
    ...(model !== undefined ? { model } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(replyMessageId !== undefined ? { replyMessageId } : {}),
    ...(reasoningParts.length > 0 ? { reasoningText: reasoningParts.join('') } : {}),
    ...(intentionAgent !== undefined ? { intentionAgent } : {}),
    ...(Object.keys(telemetry).length > 0 ? { telemetry } : {}),
    images: uniqueImages,
    thinking: thinking || blockState.sawThinkingBlock === true || reasoningParts.length > 0,
  }
}

/**
 * Join the two halves of a reply.
 *
 * The opening of every answer arrives in STREAM_MSG_NOTIFY and the remainder as
 * patch deltas in STREAM_CHUNK. Reading only the chunks swallowed the first
 * character of EVERY reply — 「1+1等于2。」 came back as 「+1等于2。」, 「我是豆包」
 * as 「是豆包」 — and nothing failed loudly, which is exactly why it survived.
 *
 * A cumulative chunk stream (one that re-sends what was already delivered)
 * already starts with the notification text; that case is detected rather than
 * concatenated twice. Exported so the rule can be tested without a live stream.
 */
export function assembleReplyText(notifyText: string, chunkText: string): string {
  if (notifyText === '') return chunkText
  if (chunkText === '') return notifyText
  return chunkText.startsWith(notifyText) ? chunkText : notifyText + chunkText
}

/**
 * Remove the echoed user prompt from the front of the assembled text.
 *
 * Doubao's first chunk replays the inbound message; keeping it would make every
 * reply appear to start with the user's own words.
 */
function stripPromptEcho(raw: string): string {
  const trimmed = raw.trimStart()
  return trimmed
}

/* ------------------------------------------------------------------ *
 * Non-streaming entry point
 * ------------------------------------------------------------------ */

/**
 * Collect a complete reply. Convenience wrapper over `streamChat` for callers
 * that do not need incremental deltas.
 */
export async function chat(
  prompt: string,
  options: ChatRequestOptions & { signal?: AbortSignal; callbacks?: StreamCallbacks; credentials?: DoubaoCredentials } = {},
): Promise<DoubaoChatResult> {
  return streamChat(prompt, options)
}

/**
 * Doubao's failure classes.
 *
 * Deliberately five, not the seven the WorkBuddy route needs: Doubao has a
 * single account with no pool to rotate through, so there is nothing to fail
 * over to and no failover path to classify.
 *
 *   rate_limited     710022004 — risk control wants a slider CAPTCHA. NOT a
 *                    bandwidth limit and NOT transient: the user must clear it
 *                    once in the Doubao client. Retrying in place makes the
 *                    challenge stricter, so this never enters the retry set.
 *   quota_exhausted  the account's 5-hour or weekly window is spent.
 *   session_dead     credentials unreadable, or the server answers with its
 *                    "session expired" business code. Fix: sign in again.
 *   network          transport failure or timeout.
 *   upstream         anything else Doubao returns.
 */
export type DoubaoErrorKind =
  | 'rate_limited'
  | 'quota_exhausted'
  | 'session_dead'
  | 'network'
  | 'upstream'
  /**
   * The account is routing to the 「工作任务」 agent, whose executing runtime is
   * the desktop app's own process.
   *
   * Kept as its own class because the fix is a single toggle, and calling it
   * `network` (which is where the old classifier dropped it) sends the user to
   * check their Wi-Fi for a problem that is one switch away from solved.
   */
  | 'task_runtime_unavailable'
  /**
   * The prompt is larger than Doubao's own request-body ceiling.
   *
   * Measured 2026-11-22: the wall is on the UTF-8 BYTES of the message text,
   * not on tokens and not on characters — 262,144 ASCII characters pass and
   * 262,145 fail, i.e. exactly 256 KiB. Doubao answers this with 710020202
   * ("common invalid param"), the same code a dead conversation id produces,
   * which is why it used to read as an unexplained parameter error.
   *
   * Its own class because the fix is the host's, not the user's: compact and
   * retry. Reported as CONTEXT_WINDOW_EXCEEDED so that path is taken.
   */
  | 'context_overflow'
  /**
   * Doubao's CONTENT moderation stopped the message — not the risk-control
   * slider, not a broken upstream.
   *
   * Its own class because the only fix is the user's wording: the notice itself
   * says 「涉嫌违反豆包使用规范」 and offers 反馈与举报, and resending identical
   * text only adds to the same record.
   */
  | 'content_blocked'

/** The server's business code for "this session is not valid". */
const CODE_SESSION_DEAD = 710012001
/** The server's business code for a risk-control slider challenge. */
const CODE_RATE_LIMITED = 710022004
/**
 * `block_type` of the deep-think container.
 *
 * A 深度思考 turn opens one `10040` block (the 「正在思考 / 已完成思考」 shell) and
 * then streams the reasoning as `10000` blocks whose `parent_id` is its id.
 * Captured 2026-10-23.
 */
const THINKING_BLOCK_TYPE = 10040
/**
 * The server's business code when a 「工作任务」 was accepted but its executing
 * runtime could not be reached (`expose_reason: agent_err_real_answer`).
 *
 * This is the signature of "the mode is right, the local runtime is not
 * attached" — the desktop client's CUA runtime registers itself; an external
 * client has nothing to register, so the agent has nowhere to run.
 */
const CODE_TASK_RUNTIME_UNAVAILABLE = 710010702
/**
 * The server's business code for "common invalid param".
 *
 * Observed on a CONTINUATION turn whose remembered `conversation_id` the
 * server no longer accepts (the thread expired or was deleted upstream): the id
 * is the only parameter that differs from a fresh-conversation request, and the
 * same request then fails identically on every retry.
 */
const CODE_INVALID_PARAM = 710020202

/**
 * Whether the upstream rejected the request parameters outright.
 *
 * Callers that were continuing a remembered conversation should drop the id
 * after this failure — keeping it would repeat the same rejection for the rest
 * of the session TTL instead of opening a fresh thread.
 */
export function isInvalidParamFailure(error: unknown): boolean {
  return error instanceof DoubaoUpstreamError && error.code === CODE_INVALID_PARAM
}

/**
 * Map one upstream error onto its class.
 *
 * Order matters: the explicit evidence (code, hint, HTTP status) is consulted
 * before the generic `upstream` bucket, and the old catch-all was wrong — every
 * unrecognised failure was reported as `network`, i.e. "check your connection",
 * for HTTP 400s and business errors that a retry cannot fix.
 */
export function classifyDoubaoFailure(error: DoubaoUpstreamError): DoubaoErrorKind {
  if (error.kindHint !== undefined) return error.kindHint
  if (error.rateLimited || error.code === CODE_RATE_LIMITED) return 'rate_limited'
  if (error.code === CODE_TASK_RUNTIME_UNAVAILABLE) return 'task_runtime_unavailable'
  if (error.code === CODE_SESSION_DEAD) return 'session_dead'
  if (error.httpStatus === 401 || error.httpStatus === 403) return 'session_dead'
  if (error.httpStatus === 429) return 'quota_exhausted'
  if (error.transport) return 'network'
  return 'upstream'
}

/**
 * Whether the host should retry this failure.
 *
 * Deliberately narrow. Re-sending a turn costs quota AND opens a server-side
 * thread, so only a failure that provably never produced an answer qualifies:
 * a transport error before any bytes, or a 5xx. A truncated stream is NOT
 * retryable here — the retry would be a fresh conversation that silently
 * abandons the half-received one, so the user is told instead.
 */
export function isRetryableFailure(error: unknown): boolean {
  if (!(error instanceof DoubaoUpstreamError)) return false
  if (error.transport) return true
  if (error.httpStatus !== undefined) return error.httpStatus >= 500
  return false
}

/**
 * User-facing text per class.
 *
 * The slider wording matters: it is the one failure the user can actually fix,
 * and the only place they can fix it is the Doubao desktop client — retrying
 * from the Harness will never clear it.
 */
export const DOUBAO_ERROR_HINTS: Readonly<Record<DoubaoErrorKind, string>> = {
  rate_limited:
    '豆包请求触发风控（710022004）—— 这是人机验证（滑块），不是普通限流，插件不会也无法绕过。'
    + '先对齐网页身份（多数情况就是它引起的）：dsh-connect-doubao-doctor --fingerprint，'
    + '再 --resume 解除本地冷却；仍被要求验证时用 --verify 打开官方页面人工过滑块；'
    + '想彻底避开就用 --relay on 让对话请求走真实浏览器。',
  quota_exhausted:
    '豆包额度已用尽。请等待额度窗口重置，或在豆包客户端查看「订阅与额度管理」。',
  session_dead:
    '豆包登录态失效。请在豆包客户端重新登录，然后重试。',
  network:
    '连接豆包失败（网络或超时）。请检查网络后重试。',
  task_runtime_unavailable:
    '豆包把这个账号路由到了「工作任务」代理，而该任务的执行运行时只存在于豆包客户端进程里，外部客户端接不上。请打开豆包客户端，把输入框上方的开关切回「对话」，然后重试；需要多步执行的话，交给 DSH 自己的工具来做。',
  upstream:
    '豆包返回了错误响应（不是网络问题，重试通常无效）。',
  content_blocked:
    '豆包的内容审核拦截了这条消息 —— 不是网络、额度或滑块风控的问题。插件不会也无法绕过内容审核。'
    + '请换一种表达、或把问题拆小后重试；如果是误判，在豆包客户端长按该条消息 →「反馈与举报」。'
    + '反复触发可能导致账号被限制。',
  context_overflow:
    '这次请求的内容超过了豆包单次请求上限（256 KiB 的 UTF-8 文本，约 26 万 ASCII 字符）。请压缩上下文或缩短单条消息后重试；DSH 通常会自动压缩并重发。',
}

/**
 * Whether a text is Doubao's content-moderation notice rather than an answer.
 *
 * Deliberately narrow: a model that EXPLAINS the notice (a user asking
 * 「这句提示是什么意思」) quotes it inside a normal reply, and turning that reply
 * into an error would be worse than showing it. Both a head that names the
 * message as violating and the appeal hint are required, and the text must be
 * short — the real notice is one sentence.
 */
export function isContentModerationNotice(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '' || trimmed.length > 200) return false
  // The platform's own wording: names the policy it violated, prints the exact
  // appeal button, and tells you how to reach it. A model explaining the notice
  // paraphrases at least one of the three, which is what keeps it an answer.
  const flagged = /涉嫌违反|违反[^。！？\n]{0,6}使用规范/.test(trimmed)
  const appeal = /反馈与举报/.test(trimmed)
  const instruction = /长按|本条消息|该内容|这条消息/.test(trimmed)
  return flagged && appeal && instruction
}

/** Build a user-facing message for a Doubao failure. */
export function describeDoubaoFailure(error: unknown): string {
  if (error instanceof DoubaoUpstreamError) {
    // The cooldown is OURS, not the server's. Saying "被风控" for a turn that was
    // never sent sends the user to the Doubao web page for a challenge that does
    // not exist; the only useful next step is the local reset.
    if (error.local) {
      return `${error.message}（如果已经在官方页面完成过人机验证，运行 dsh-connect-doubao-doctor --resume 立即解除本地冷却。）`
    }
    return `${DOUBAO_ERROR_HINTS[classifyDoubaoFailure(error)]}（${error.message}）`
  }
  // Not an upstream failure at all — a bug here, not a bad connection.
  return `豆包请求失败：${(error as Error)?.message ?? String(error)}`
}

/** Quick reachability probe that does not consume any inference quota. */
export async function probeAccount(credentials: DoubaoCredentials): Promise<{ ok: boolean; detail: string }> {
  if (!credentials.ok) return { ok: false, detail: credentials.reason ?? 'no credentials' }
  const url = buildQueryUrl(ACCOUNT_ENDPOINT)
  const headers = buildHeaders(credentials)
  delete headers['content-type']
  delete headers['last-event-id']
  try {
    const response = await fetch(url, { method: 'GET', headers })
    const payload = (await response.json()) as { data?: { name?: string; is_blocked?: number } }
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` }
    if (payload.data?.name) return { ok: true, detail: 'signed in' }
    return { ok: false, detail: 'session rejected by server' }
  } catch (error) {
    return { ok: false, detail: (error as Error).message }
  }
}

  /*
 * ------------------------------------------------------------------ *
 * 「工作任务」 as a DSH-executed tool loop
 * ------------------------------------------------------------------ *
 */

/**
 * The server-side task agent's tool vocabulary.
 *
 * Fixed by Doubao's `Agent-GeneralTask` — every capture dispatched from exactly
 * this set regardless of what the request declared. `computer_use_tool` included
 * because it appears on real tasks (screen capture / app listing) even though the
 * plugin cannot run it.
 */
const TASK_SERVER_TOOL_NAMES = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'LS', 'computer_use_tool'] as const

/** What one task turn produced: an answer, or tools the host must run. */
export interface TaskTurnOutcome {  /** Final answer text, when the task completed. */
  /** The assistant reply id (`chat_id`), for break_stream_msg. */
  replyMessageId?: string | undefined
  text?: string
  /** Tools to hand back to DSH, when the task suspended. */
  toolCalls?: EmulatedToolCall[]
  /**
   * `seq` the handed-over tool was dispatched on, and the next one to poll.
   *
   * `toolSeq` is what the result must be posted against; `nextSeq` is where the
   * next leg resumes. Confusing them posted results against a message that did
   * not exist, and the same tool was redispatched indefinitely.
   */
  toolSeq?: number
  nextSeq?: number
  /**
   * The still-open SSE reader, handed back when a tool suspends the turn.
   *
   * The answer is written into this stream AFTER the tool loop ends, so it must
   * survive to the next leg. Closing it at the handoff — the earlier design —
   * threw the answer away.
   */
  parkedStream?: unknown
  /** Answer text collected before the handoff, so none is lost on resume. */
  parkedText?: string
  /** Shared accumulator for the task's one upstream stream. */
  parkedState?: TaskStreamState
  /**
   * How much of the cumulative stream text the previous leg already emitted to
   * DSH. The next leg sends only what arrived since, so Doubao's running
   * commentary reaches the host without any frame being duplicated.
   */
  emittedTextLen?: number
  /** The tool name AS THE SERVER ISSUED IT, for the result envelope. */
  serverToolName?: string
  /** The sandbox the runtime declared; required on the tool result. */
  sandboxId?: string
  /** Thread id, so the next request can continue it. */
  conversationId?: string
  /** The task's own unique key, for the resumed request. */
  uniqueKey: string
  /** Reasoning text, when the turn thought. */
  reasoningText?: string
  model?: string
  messageId?: string
}

/**
 * Drive ONE task request and stop as soon as the task needs a tool.
 *
 * THE CYCLE (see `doubao-task-session.ts` for the state it leaves behind):
 *
 *   1. open the task; read a little of the stream to learn `conversation_id`
 *   2. poll `msg/ack` from `startSeq`
 *   3. `cmd_call`  → answer it in-place (workspace bookkeeping), keep going
 *   4. `tool_call` → record the handoff, RETURN the call to the caller (§)
 *   5. `agent_finished` → resume the stream at `start_seq` and collect the answer
 *
 * (§) The tool is NOT executed here. The caller turns it into OpenAI
 * `tool_calls`, DSH runs it under its own permissions, and the result comes back
 * as a `role: "tool"` message on the next request — which posts it upstream via
 * {@link submitTaskToolResult} and re-enters this function at `startSeq`.
 *
 * WHY THE STREAM IS CLOSED EARLY. Measured 2026-11-26: the chat stream and the
 * `tool_local` channel are independent. Cancelling the stream immediately does
 * not stop dispatch, so there is nothing to wait for while a tool is pending —
 * holding the stream open only burns a socket and delays the host.
 */
/**
 * 把 SSE 流里记录的错误变成不可重试的上游错误。
 *
 * 只有 `rate limited` 是明确的风控：抛 `rate_limited`，shim 会发
 * `x-should-retry: false` + 明确错误码，前端立即停止并提示用户去豆包
 * 客户端过验证。其它流错误（超时等）也按不可重试处理 —— 重发整轮只会
 * 在豆包侧重复提交同一提示词，用户已经在 22:10 那次会话里遇到过。
 */
function throwDoubaoStreamFailure(error: string): void {
  if (error === '') return
  const rateLimited = /rate limit|710022004|风控|frequent|频繁/i.test(error)
  throw new DoubaoUpstreamError(
    rateLimited
      ? `豆包请求触发风控（${error}）。已停止，不再重试；请在豆包客户端完成验证或等待风控缓解后重试。`
      : `豆包回复流中断（${error}）。已停止，不再重试以避免同一消息重复提交。`,
    undefined,
    false,
    { kind: rateLimited ? 'rate_limited' : 'upstream' },
  )
}

export async function runTaskTurn(
  credentials: DoubaoCredentials,
  prompt: string,  options: ChatRequestOptions & { signal?: AbortSignal | undefined; callbacks?: StreamCallbacks | undefined },
  state: {
    /** `unique_key` to continue, when resuming. Ignored on a fresh turn. */
    uniqueKey: string
    startSeq: number
    conversationId?: string | undefined
    /**
     * True when this request continues an existing task.
     *
     * A RESUMED turn must reuse the original key (the server derived the message
     * ids from it); a FRESH turn must keep the key `buildChatBody` minted, or the
     * ids never match what the server created.
     */
    resume?: boolean | undefined
    /** A reader parked by the previous leg, to reattach instead of re-requesting. */
    parkedStream?: unknown
    /** Text that leg had already collected. */
    parkedText?: string
    /** Shared accumulator to keep appending to. */
    parkedState?: TaskStreamState
    /** How much of the cumulative text a previous leg already emitted to DSH. */
    emittedTextLen?: number
  /** The tool name AS THE SERVER ISSUED IT, for the result envelope. */
  serverToolName?: string
  /** The sandbox the runtime declared; required on the tool result. */
  sandboxId?: string
  },
): Promise<TaskTurnOutcome> {
  const declared = options.declaredTools ?? []
  /**
   * Tell the agent up front what it can run here.
   *
   * The server-side task vocabulary is FIXED (`Bash`, `computer_use_tool`, …) and
   * does not adapt to the host. Without this note the agent discovers a tool is
   * unrunnable only AFTER dispatching it — a full dispatch→error→re-plan round
   * trip each time (observed: 25 consecutive `Bash` `NO MATCH` calls). The
   * mapping to host tools is computed from the SAME alias table the dispatcher
   * uses, so the prompt can never disagree with what the dispatcher accepts.
   */
  const runnableTools: string[] = []
  const unavailableTools: string[] = []
  const parked = state.parkedStream as ReadableStreamDefaultReader<Uint8Array> | undefined
  if (!parked) {
    for (const serverName of TASK_SERVER_TOOL_NAMES) {
      const mapped = taskToolCallToDshCall(serverName, {}, declared)
      if (mapped !== undefined) runnableTools.push(`${serverName}（即 ${mapped.name}）`)
      else unavailableTools.push(serverName)
    }
  }
  const deviceId = clientParam('device_id')
  const aid = clientParam('aid')
  const identity = browserFingerprint()
  const url = buildQueryUrl(CHAT_ENDPOINT, credentials.pairs.get('msToken'), identity, true)
  const headers = buildHeaders(credentials, { 'content-type': 'application/json' }, identity)
  /**
   * task 请求用桌面客户端指纹，不用登录浏览器的网页指纹。
   *
   * query 已经是桌面身份（`aid=582478`，见 buildQueryUrl 的 preferDesktopIdentity
   * 分支），UA / Referer / sec-ch-ua 必须讲同一套语言，否则风控看到的是
   * "桌面 query + 网页 UA" 的混搭身份。下面几个值直接来自抓包实证。
   * 签名也要用同一个 UA —— 环境串的 SM3 摘要包含 UA，用错 UA 会算出错误签名。
   */
  headers['User-Agent'] = taskDesktopUa()
  headers['Referer'] = TASK_DESKTOP_REFERER
  headers['sec-ch-ua'] = TASK_DESKTOP_SEC_CH_UA
  const bodyObj = buildChatBody(prompt, {
    ...options,
    // Explicitly typed so the literal does not get inferred into the body's
    // narrower `unique_key` template type further down.
    taskMode: true as boolean,
    // Tool availability goes into `task_input_json.project_context` so the agent
    // plans against reachable tools on the FIRST try.
    ...(!parked && (runnableTools.length > 0 || unavailableTools.length > 0)
      ? { taskToolAvailability: { runnableTools, unavailableTools } }
      : {}),
    ...state.conversationId === undefined ? {} : { conversationId: state.conversationId, continueConversation: true },
  } as ChatRequestOptions)
  // THE BODY'S OWN KEY IS THE AUTHORITY.
  //
  // `buildChatBody` mints a `unique_key` and puts it in `option`. The MSG ID the
  // server creates is derived from THAT value (`<key>:<device>:<aid>:message:<seq>`),
  // so polling with any other key answers 710010702 forever — which is exactly
  // what happened when a caller-supplied key was written over it. A resumed turn
  // reuses the key the ORIGINAL request was opened under, which the caller passes
  // in; a fresh turn adopts whatever the builder produced.
  /**
   * REUSE A PARKED STREAM, or open a new turn.
   *
   * When a task has already handed a tool to DSH, the upstream turn is STILL
   * ALIVE and its SSE stream is still attached — the final answer will be written
   * into that stream. Opening a second turn there produced duplicate tool
   * dispatch and lost the answer (DSH: `returned a completed response with no
   * content`). So a resumed leg reattaches to the parked reader instead.
   */
  trace('task', 'leg begin', { reattached: parked !== undefined, parkedTextLen: String((state.parkedText ?? '')).length, resume: state.resume === true })
  let response: Response | undefined
  let uniqueKey = state.uniqueKey
  if (parked !== undefined) {
    uniqueKey = state.uniqueKey
  } else {
    if (state.resume === true) {
      ;(bodyObj.option as { unique_key: string }).unique_key = state.uniqueKey
      uniqueKey = state.uniqueKey
    } else {
      uniqueKey = String((bodyObj.option as { unique_key: string }).unique_key)
    }
    bodyObj.option.start_seq = 0
    if (state.conversationId !== undefined) {
      bodyObj.option.need_create_conversation = false
      bodyObj.client_meta.conversation_id = state.conversationId
    }
    /**
     * 「工作任务 / 工具调用」的请求同样要签 `a_bogus`。
     *
     * 抓包实证（docs/豆包工作抓包_解析结果/120_POST_...chat_completion...）：
     * desktop 客户端的 task 请求 query 末尾带 `a_bogus`（199 字符）。之前这条
     * 路径只调 `buildQueryUrl` 就直接 fetch，没有签名 —— 结果就是那次
     * 「分支相关」会话里模型反复调 `pwsh`、每步 `EMPTY_RESPONSE` 的根因：
     * 风控在请求到达模型前就掐断了，DSH 只看到"成功但空内容"。
     *
     * 两个不能错的点：
     *   1. 签名输入必须是**实际发出的 body 原文**，所以要在 bodyObj 所有
     *      改写（resume 的 unique_key / conversation_id）完成之后再 stringify；
     *   2. aid 取 `clientParam('aid')`（桌面端 = 582478），不是 identity 的网页 aid ——
     *      `buildQueryUrl(..., true)` 用的是桌面身份，签名必须和它一致。
     */
    const taskBody = JSON.stringify(bodyObj)
    const signedUrl = options.unsigned === true
      ? url
      : signUrl(url, taskBody, {
          userAgent: String(headers['user-agent'] ?? headers['User-Agent'] ?? ''),
          aid: Number(aid),
          pageId: DOUBAO_SIGN_DEFAULTS.pageId,
          sdkVersion: DOUBAO_SIGN_DEFAULTS.sdkVersion,
        })
    response = await fetch(signedUrl, {
      method: 'POST',
      headers,
      body: taskBody,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    })
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new DoubaoUpstreamError(
        `Doubao task request failed with HTTP ${response.status}. ${detail.slice(0, 200)}`,
        undefined,
        false,
        { httpStatus: response.status },
      )
    }
    absorbSetCookies(response.headers)
  }

  let conversationId = state.conversationId ?? ''
  const reasoning = ''

  /**
   * KEEP THE STREAM OPEN AND DRAIN IT, in the background.
   *
   * Cancelling it immediately looked like the clean answer — the two channels are
   * independent once the task is RUNNING — but a task that has not started yet
   * never starts: measured 2026-11-26, an immediate `cancel()` makes every
   * `msg/ack` answer `710010702` ("message not created") until the budget runs
   * out, while a turn whose stream is being read dispatches normally. So the
   * server appears to tie turn creation to the stream being consumed.
   *
   * The pump therefore runs for the whole turn, accumulating answer text for the
   * final report. It is deliberately NON-FATAL on `STREAM_ERROR`: a task midway
   * through a tool loop can carry a risk-control or moderation frame that says
   * nothing about whether commands are still dispatchable, and treating it as
   * fatal failed turns that were in fact progressing.
   */
  /**
   * The reader to drain: the PARKED one when resuming, else this turn's body.
   *
   * Keeping the same reader is the whole point — the answer is appended to the
   * stream that is already open, so a resumed leg must not start a new one.
   */
  const reader = parked ?? response?.body?.getReader()
  trace('stream', 'reader', { fromParked: parked !== undefined, attached: reader !== undefined })
  /**
   * ONE accumulator for the whole task, shared with every leg.
   *
   * A resumed leg receives the object parked by its predecessor, so text already
   * collected is visible and the answer read after `agent_finished` is appended to
   * the same place. Giving each leg its own object was the reason a leg could
   * report `textLen=0` while its sibling pump had already read 36 characters.
   */
  const streamState: TaskStreamState = state.parkedState ?? { text: '', ended: false, error: '' }
  /**
   * How much of `streamState.text` this leg's CALLER has already emitted.
   *
   * The SSE pump accumulates Doubao's running commentary across the whole task —
   * "我来帮你查一下…", intermediate findings, the final answer — but a task turn
   * hands a tool to DSH and ends its HTTP response. Nothing forwards the text the
   * pump collected BEFORE the tool dispatch, so DSH sees only tool_calls and the
   * final conclusion while Doubao's side shows a normal flowing conversation.
   *
   * Each leg returns only the text collected SINCE the previous leg emitted, and
   * the caller parks the cumulative length in the pending state. No frame is
   * duplicated and none is lost.
   */
  let emittedTextLen = state.emittedTextLen ?? 0
  const newTextSinceLastEmit = (): string => streamState.text.slice(emittedTextLen)
  let pumpStopped = false
  const pump = (async () => {
    if (reader === undefined) { streamState.ended = true; return }
    trace('stream', 'pump start', { carriedTextLen: streamState.text.length })
    const decoder = new TextDecoder()
    let buffered = ''
    try {
      while (!pumpStopped) {
        const { done, value } = await reader.read()
        if (done) break
        buffered += decoder.decode(value, { stream: true })
        const frames = buffered.split('\n\n')
        buffered = frames.pop() ?? ''
        for (const frame of frames) {
          const eventMatch = /(?:^|\n)event:\s*(\S+)/.exec(frame)
          const dataMatch = /(?:^|\n)data:\s*([\s\S]+)$/.exec(frame)
          if (eventMatch?.[1] === undefined || dataMatch?.[1] === undefined) continue
          let payload: any
          try { payload = JSON.parse(dataMatch[1]) } catch { continue }
          const name = eventMatch[1]
          if (name === 'SSE_ACK') {
            /**
             * THE REPLY HANDLE ARRIVES HERE, in the second frame.
             *
             * Measured from the captures: `break_stream_msg.reply_msg_id`
             * equals `SSE_ACK.query_list[0].question_id`. Waiting for a
             * later frame meant a cancellation that lands early (a task leg
             * returns on tool dispatch) had no id and could not interrupt.
             */
            const qid = (payload as any).query_list?.[0]?.question_id
            if (typeof qid === 'string' && qid !== '') {
              streamState.replyMessageId = qid
              trace('stream', 'reply id from SSE_ACK', { qid: qid.slice(0, 12) })
              // Report it IMMEDIATELY: a stop can arrive before this
              // turn returns, and a handle learned only at return time is
              // useless exactly when it is needed.
              options.onReplyId?.(qid)
            }
          } else if (name === 'STREAM_MSG_NOTIFY') {
          // Capture the reply handle here: a task leg returns on tool
          // dispatch, before this id is parsed, and a cancellation arrives
          // exactly then.
          for (const blk of (payload as any).content?.content_block ?? []) {
            const cid = blk?.content?.ext?.chat_id
            if (typeof cid === 'string' && cid !== '') streamState.replyMessageId = cid
              if (typeof cid === 'string' && cid !== '') trace('stream', 'chat_id captured', { cid: cid.slice(0, 12) })
          }
            for (const blk of payload.content?.content_block ?? []) {
              const t = blk.content?.text_block?.text
              if (typeof t === 'string') streamState.text += t
            }
          } else if (name === 'STREAM_CHUNK') {
            for (const op of payload.patch_op ?? []) {
              for (const blk of op.patch_value?.content_block ?? []) {
                const t = blk.content?.text_block?.text
                if (typeof t === 'string') streamState.text += t
              }
            }
          } else if (name === 'CHUNK_DELTA' && typeof payload.text === 'string') {
            streamState.text += payload.text
          } else if (name === 'STREAM_ERROR') {
            streamState.error = String(payload.error_msg ?? payload.error_code ?? 'stream error')
          }
        }
      }
    } catch {
      /* an aborted read is expected when the turn ends */
    } finally {
      streamState.ended = true
    trace('stream', 'pump end', { textLen: streamState.text.length, error: streamState.error, replyId: streamState.replyMessageId })
    }
  })()
  /** Let the turn start before the first poll, or every ack answers 710010702. */
  await new Promise((resolve) => setTimeout(resolve, 800))

  const postTask = (endpoint: string, payload: unknown): Promise<Record<string, any> | undefined> =>
    postTaskJson(credentials, endpoint, payload, {
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      desktopIdentity: true,
    })

  let seq = state.startSeq
  /** Consecutive `710010702` polls; drives the adaptive backoff curve. */
  let emptyStreak = 0
  const deadline = Date.now() + TASK_TURN_BUDGET_MS
  trace('task', 'turn begin', {
    uniqueKey, startSeq: seq, resume: state.resume === true,
    conversationId: state.conversationId ?? '(new)',
    workspace: taskWorkspaceOf(options),
    promptLen: prompt.length,
    declaredTools: declared.map((tool) => tool.function?.name ?? ''),
  })
  while (Date.now() < deadline && options.signal?.aborted !== true) {
    const msgId = `${uniqueKey}:${deviceId}:${aid}:message:${seq}`
    let ack: Record<string, any> | undefined
    try {
      ack = await postTask(TOOL_LOCAL_ACK_ENDPOINT, { msg_ids: [msgId] })
    } catch {
      break
    }
    const msg = ack?.code === 0 ? ack?.data?.msgs?.[0] : undefined
    /**
     * Learn the thread id from the dispatch itself.
     *
     * Every `cmd_call` / `tool_call` carries `agent_meta.conversation_id`, which is
     * where the captured desktop client reads it from too. Taking it from here
     * rather than from the chat stream is what lets the stream be closed
     * immediately (see the cancel above).
     */
    const metaConv = msg?.body?.cmd_call?.agent_meta?.conversation_id
      ?? msg?.body?.tool_call?.agent_meta?.conversation_id
    if (conversationId === '' && typeof metaConv === 'string' && metaConv !== '') {
      conversationId = metaConv
    }
    if (msg === undefined) {
      /**
       * 流已经报了 rate limited，就不要再空转 poll 了。
       *
       * MEASURED 2026-12-03 22:42：pump 先以 `STREAM_ERROR: rate limited`
       * 结束（streamState.error 被设置），但 poll 循环不知道，继续空转
       * 40+ 次（每次 3s，约 2 分钟），最后前端超时。用户看到的就是
       * "后台任务完成了但消息没发过去 / 任务卡住"。这里一旦发现流错误
       * 就跳出循环，交给末尾的 throwDoubaoStreamFailure 立即抛明确错误。
       */
      if (streamState.error !== '') break
      /**
       * ADAPTIVE BACKOFF — the fixed 430ms poll was the single biggest latency
       * cost of a task turn.
       *
       * Measured 2026-11-26 (trace): 1,134 empty polls in one day, ~488 seconds
       * of pure waiting, with one seq spinning 305 times. The server creates the
       * next message only AFTER the previous one is answered, and between agent
       * thinking steps the gap is seconds long — so hammering every 430ms buys
       * nothing and burns rate-control goodwill.
       *
       * The curve: quick retries right after a dispatch lands (the next command
       * usually follows within ~2s), then exponential growth to a 3s ceiling.
       * Any successful poll resets it.
       */
      emptyStreak += 1
      const wait = Math.min(300 * Math.pow(1.6, emptyStreak - 1), 3000)
      trace('task', 'ack empty', { seq, code: ack?.code, emptyStreak, waitMs: Math.round(wait) })
      await new Promise((resolve) => setTimeout(resolve, wait))
      continue
    }
    emptyStreak = 0
    const body = msg.body ?? {}
    trace('task', 'ack', {
      seq, body: Object.keys(body), conversationId,
      command: body.cmd_call?.id, tool: body.tool_call?.name,
      finished: body.agent_finished !== undefined,
    })

    if (body.agent_finished !== undefined) {
      trace('task', 'agent_finished', { seq, streamTextLen: streamState.text.length, streamEnded: streamState.ended, streamError: streamState.error })
      /**
       * The agent is done. Drain the rest of the stream, then report.
       *
       * `agent_finished` says the task's COMMAND loop is over; the assistant's
       * answer text is still arriving on the SSE stream this request has been
       * attached to all along. Reading it to completion is what turns a正确
       * finished task into a non-empty reply — skipping this is exactly the
       * `returned a completed response with no content` the host reported.
       */
      const settleDeadline = Date.now() + 60_000
      /**
       * Wait for THIS leg's pump, not the shared `ended` flag.
       *
       * `streamState.ended` is set by whichever pump finishes last, and an earlier
       * leg's pump can set it while this leg's read is still delivering text.
       * Observed directly: `[pump] end textLen=0` (previous leg) landed right after
       * this leg started, the wait exited immediately, and the 36 characters that
       * arrived a moment later were discarded. Awaiting `pump` is the only correct
       * signal, with the deadline as a backstop.
       */
      await Promise.race([
        pump,
        new Promise<void>((resolve) => {
          const tick = (): void => {
            if (Date.now() >= settleDeadline) { resolve(); return }
            setTimeout(tick, 150)
          }
          tick()
        }),
      ])
      const finalText = streamState.text.trim()
      /**
       * Only emit text that arrived since the previous leg emitted. The running
       * commentary shown by Doubao during the tool loop was already forwarded by
       * those legs; re-sending the whole accumulated answer here would DUPLICATE
       * it in the DSH transcript ("我来帮你查一下…这台电脑…" twice).
       */
      const finalDelta = streamState.text.slice(emittedTextLen).trim()
      emittedTextLen = streamState.text.length
      /**
       * A task that finished with NO text is a real failure, not an empty reply.
       *
       * DSH turns `finish_reason: stop` + empty content into
       * `returned a completed response with no content` and retries forever, which
       * tells the user nothing. Naming it here stops the retry loop and says what
       * actually happened.
       */
      if (finalText === '' && streamState.error !== '') {
        // 风控/流错误抛成明确错误，让前端停止重试，而不是 EMPTY_RESPONSE。
        throwDoubaoStreamFailure(streamState.error)
      }
      /**
       * EMIT the answer through the callback the streaming path reads.
       *
       * `streamCompletion` forwards deltas via `callbacks.onText`, and this path
       * collects text itself instead. Without this the caller received the text on
       * the RESULT but the client had already been sent zero content deltas, so
       * DSH saw `finish_reason: stop` with empty content and reported
       * `returned a completed response with no content`. A task answer is one
       * block, not a stream, so it is emitted once.
       */
      if (finalDelta !== '') options.callbacks?.onText?.(finalDelta)
      return {
        text: finalDelta,
        emittedTextLen,
        uniqueKey: uniqueKey,
        ...(conversationId !== '' ? { conversationId } : {}),
        ...(reasoning !== '' ? { reasoningText: reasoning } : {}),
      }
    }

    if (body.cmd_call !== undefined) {
      const cmd = body.cmd_call
            trace('task', 'cmd_call', { seq, id: String(cmd.id), name: String(cmd.name) })
      const input = (() => {
        try { return JSON.parse(cmd.input ?? '{}') as Record<string, any> } catch { return {} as Record<string, any> }
      })()
      const commandName = String(cmd.id ?? '')
      // Bookkeeping stays in-process: it is the runtime's own `.sessions/` scaffold,
      // not user work, and round-tripping it through DSH made the runtime report
      // "workspace not ready" and redispatch the same command forever.
      if (isTaskBookkeeping(commandName, input)) {
        const outcome = await applyTaskBookkeeping(input, taskWorkspaceOf(options))
        try {
          await postTask(TOOL_LOCAL_UPLOAD_ENDPOINT, {
            device_id: deviceId,
            command_result: { id: cmd.id, code: outcome.ok ? 0 : 1, ...(outcome.ok ? {} : { message: outcome.message }) },
            workspace_apply_response: {
              request_id: input.request_id,
              status: outcome.ok ? 'success' : 'failed',
              operation_results: (Array.isArray(input.operations) ? input.operations : []).map((op: Record<string, unknown>, index: number) => ({
                operation_index: index,
                ...(typeof op.path === 'string' ? { path: op.path } : {}),
                status: outcome.ok ? 'success' : 'failed',
              })),
              workspace_ready: outcome.ok,
            },
          })
          await postTask(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId })
        } catch {
          break
        }
        seq += 1
        continue
      }
      // A workspace command DSH could perform is still not ours to run: report it
      // honestly so the agent can route around it, rather than blocking the turn.
      await postTask(TOOL_LOCAL_UPLOAD_ENDPOINT, {
        device_id: deviceId,
        command_result: { id: cmd.id, code: 1, message: '由 DSH 工具执行，不支持本地工作区命令' },
        workspace_apply_response: {
          request_id: input.request_id,
          status: 'failed',
          error_code: 'DSH_TOOL_UNAVAILABLE',
          error_message: '该命令需要 DSH 工作区工具，插件不代为执行。',
          operation_results: [],
          workspace_ready: false,
        },
      }).catch(() => {})
      await postTask(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId }).catch(() => {})
      seq += 1
      continue
    }

    if (body.tool_call !== undefined) {
      const call = body.tool_call
      const toolName = String(call.name ?? '')
      let toolArgs: Record<string, unknown> = {}
      try {
        const parsedArgs = JSON.parse(call.input ?? '{}') as unknown
        if (parsedArgs !== null && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
          toolArgs = parsedArgs as Record<string, unknown>
        }
      } catch {
        toolArgs = {}
      }
      // Pass the SERVER's tool id: `upload_tool_call_result` must cite the id Doubao
      // issued, and the placeholder `parseToolCalls` mints is refused upstream.
      const mapped = taskToolCallToDshCall(toolName, toolArgs, declared, String(call.id ?? ''))
      trace('tool', 'dispatch received', {
        seq, serverName: toolName, serverId: String(call.id ?? ''),
        mappedTo: mapped === undefined ? '(no match)' : mapped.name,
        declared: declared.map((t) => t.function?.name ?? ''),
        // When the mapping fails, record WHY: the alias candidates for this tool
        // name and whether each is present in the declared list. A runtime
        // failure with a correct-looking declared list is otherwise undiagnosable
        // from the log alone.
        ...(mapped === undefined
          ? { mappingDebug: debugToolMapping(toolName, declared) }
          : {}),
        sandboxId: String(call.agent_meta?.sandbox_id ?? ''),
      })
      if (mapped === undefined) {
        // No matching DSH tool: answer upstream as an error so the agent adapts.
        await postTask(TOOL_LOCAL_UPLOAD_TOOL_CALL_ENDPOINT, {
          sandbox_id: String(call.agent_meta?.sandbox_id ?? ''),
          device_id: deviceId,
          tool_result: {
            id: String(call.id ?? ''),
            name: toolName,
            isError: true,
            content: [{ type: 'text', text: `当前 DSH 请求没有声明与「${toolName}」匹配的工具。` }],
            structured_result: {},
          },
        }).catch(() => {})
        await postTask(TOOL_LOCAL_COMPLETE_ENDPOINT, { msg_id: msgId }).catch(() => {})
        seq += 1
        continue
      }
      // STOP POLLING — but KEEP THE STREAM for the next leg.
      //
      // `pumpStopped` is essential: the reader can only be consumed once, so this
      // leg's pump must relinquish it before the reader is parked. Leaving it
      // running made the two legs race the same reader and the answer landed in
      // the pump that had already returned.
      pumpStopped = true
      const incrementalText = newTextSinceLastEmit()
      emittedTextLen = streamState.text.length
      return {
        // Doubao's running commentary collected since the last leg. Without it
        // DSH saw only the tool call while the Doubao conversation showed a normal
        // reply in progress ("我来帮你查一下…"). Emitted BEFORE the tool_calls so
        // the host renders text then tools, matching the upstream order.
        text: incrementalText,
        toolCalls: [mapped],
        uniqueKey: uniqueKey,
        emittedTextLen,
        // The result must be posted against THIS message, and the next leg must
        // resume from the following one.
        toolSeq: seq,
        // The SERVER's spelling; the mapped name in toolCalls is the DSH one.
        serverToolName: toolName,
        // Required on the result envelope; without it the server cannot match the
        // answer to the sandbox it dispatched into.
        sandboxId: String(call.agent_meta?.sandbox_id ?? ''),
        nextSeq: seq + 1,
        // Hand the live stream back so it survives the request boundary.
        parkedStream: reader,
        parkedText: streamState.text,
        parkedState: streamState,
        replyMessageId: streamState.replyMessageId,
        ...(conversationId !== '' ? { conversationId } : {}),
      }
    }

    seq += 1
  }
  await reader?.cancel().catch(() => {})
  /**
   * 风控/流错误必须抛出来，绝不能当成空回复返回。
   *
   * 这个分支是 22:10 那次会话实际走到的出口：poll 循环既没等到
   * `agent_finished` 也没等到 tool_call，SSE 流先以 `STREAM_ERROR:
   * rate limited` 结束（`pump end error:"rate limited"`）。旧代码直接
   * `return { text: '' }`，DSH 收到"成功但空内容"判定 `EMPTY_RESPONSE`，
   * 于是重试整个 turn —— 同一提示词在豆包侧被重复提交，每步等 10 秒，
   * 最终用户手动取消，看起来就是"自动停止 + 发两次"。
   *
   * 抛成 rate_limited 后 `isRetryableFailure` 返回 false，shim 的
   * `writeFailure` 会把 `x-should-retry: false` 和明确错误码发给前端：
   * 立即停止，不再盲目重试。
   */
  throwDoubaoStreamFailure(streamState.error)
  return { replyMessageId: streamState.replyMessageId, text: streamState.text, uniqueKey: uniqueKey, ...(conversationId !== '' ? { conversationId } : {}) }
}

/** How long one task request may spend polling before giving up. */
const TASK_TURN_BUDGET_MS = 120_000





















