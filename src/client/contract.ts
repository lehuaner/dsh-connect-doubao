/**
 * Shared contract between the host routes and the browser card.
 *
 * The types here are a MIRROR of what `src/doubao-status.ts` actually sends.
 * They are duplicated rather than imported so the browser bundle never pulls in
 * a Node module (`node:http`, the cookie jar) — importing the real route file
 * from client code would drag DPAPI and the filesystem into the renderer.
 *
 * SECURITY: this is a NUMBER view. No cookie, no token, no account id, no email
 * or phone ever crosses this boundary, and the card renders nothing else.
 *
 * @module dsh-connect-doubao/client-contract
 */

/** Route the card reads, relative to the Harness web server origin. */
export const DOUBAO_QUOTA_PATH = '/plugins/dsh-connect-doubao/quota'

/** One consumption window as the card consumes it. */
export interface DoubaoQuotaWindowView {
  /** Percent of this window already consumed, 0-100. */
  usedPercent: number
  /** Percent still available, 0-100. */
  remainingPercent: number
  /** Epoch ms when this window resets. Null when the server sent no instant. */
  resetsAt: number | null
  /** Epoch ms until reset, as computed host-side. Null when unknown. */
  resetsInMs: number | null
  /** Server-provided group name, e.g. 「活动赠送额度」. */
  label: string | null
  /** True when the window only starts counting on first use. */
  startsOnUse: boolean
  /** Raw amounts, when the plan reports them instead of a percentage. */
  usedAmount: number | null
  totalAmount: number | null
}

/** The quota payload `GET|POST {DOUBAO_QUOTA_PATH}` returns. */
export interface DoubaoQuotaView {
  ok: boolean
  /** Where the Doubao profile was found. A path, never a credential. */
  profile: string
  /** Subscription name, e.g. 「标准套餐」. */
  plan: string | null
  /** True when Doubao reports all entitlements consumed. */
  exhausted: boolean
  windows: {
    /** The main allowance: package credits (`window_type: 4`). */
    package: DoubaoQuotaWindowView | null
    /** Retired 5-hour window; only an older payload still reports it. */
    fiveHour: DoubaoQuotaWindowView | null
    /** Retired weekly window; only an older payload still reports it. */
    weekly: DoubaoQuotaWindowView | null
    /** Promotional grants ("活动赠送额度"); usually zero or one. */
    incentive: DoubaoQuotaWindowView[]
  }
  /**
   * Remaining credits across every window that reports amounts —
   * the app's own 「可用额度」 headline. Null when nothing reports amounts.
   */
  available: number | null
  /** Epoch ms when this reading was taken. */
  fetchedAt: number
  /** Host-side failure text, or null. */
  error: string | null
}

/**
 * How the card should explain the current state.
 *
 * `signed_out` and `unreadable` are deliberately DIFFERENT: the first is a fix
 * the user performs in the Doubao app, the second is a local failure this plugin
 * cannot diagnose further — collapsing them into one "not signed in" message
 * sends the user to re-login when re-login cannot possibly help.
 */
export type DoubaoAccountState =
  /** Initial quota read is still in flight. */
  | 'loading'
  /** Quota read cleanly. */
  | 'ok'
  /** Doubao holds no usable session cookie. Re-login in the app fixes this. */
  | 'signed_out'
  /** Credentials exist but could not be read (DPAPI / profile missing). */
  | 'unreadable'
  /** Upstream refused the session as dead. Re-login fixes this. */
  | 'session_dead'
  /** Risk-control slider. Only the Doubao app can clear it. */
  | 'risk_challenge'
  /** Quota fully consumed; the window must reset. */
  | 'exhausted'
  /** Network/timeout reaching Doubao. */
  | 'network'

export interface ClassifyQuotaOptions {
  loading?: boolean | undefined
  auth?: DoubaoAuthView | undefined
  routeError?: string | null | undefined
}

/**
 * Classify the payload into one account state.
 *
 * Classification is done from the HOST's error text plus the view's own shape,
 * because the host is the only side that can see the upstream error class. The
 * text is matched loosely on purpose: the host owns the wording, this side owns
 * the presentation, and a wording change must degrade to `network` rather than
 * crash the card.
 */
export function classifyQuotaView(
  view: DoubaoQuotaView | undefined,
  options?: ClassifyQuotaOptions,
): DoubaoAccountState {
  if (view === undefined) {
    if (options?.loading === true) return 'loading'
    if (options?.auth?.signedIn === false) {
      const detail = options.auth.detail ?? ''
      if (/dpapi|decrypt|无法解密|无法读取|格式损坏/i.test(detail)) return 'unreadable'
      return 'signed_out'
    }
    if (options?.routeError !== undefined && options.routeError !== null && options.routeError !== '') {
      return 'network'
    }
    return 'unreadable'
  }
  if (view.ok) return view.exhausted ? 'exhausted' : 'ok'
  const text = (view.error ?? '').toLowerCase()
  // A missing profile or a failed decrypt is a LOCAL read failure, not a
  // sign-out: re-logging into the app changes nothing.
  if (/dpapi|decrypt|unprotect|password data|encrypted_key|local state|无法解密|无法读取|格式损坏/i.test(text)) return 'unreadable'
  if (/710012001|session_dead|session rejected|http 401|http 403/i.test(text)) return 'session_dead'
  // The host's own "no browser session yet" text is Chinese, and so are the
  // upstream hints, so both languages are matched: a session problem misread as
  // a network problem sends the user to check their Wi-Fi instead of scanning.
  if (/session cookie|sign in|login|还没有浏览器登录态|credentials unavailable|登录态|重新登录/i.test(text)) return 'signed_out'
  if (/710022004|risk|slider|captcha|rate.?limit|风控|滑块/i.test(text)) return 'risk_challenge'
  return 'network'
}

/** Milliseconds → a compact 「3 小时 12 分」 style countdown. */
export function formatCountdown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const totalMinutes = Math.floor(ms / 60_000)
  const days = Math.floor(totalMinutes / 1440)
  const hours = Math.floor((totalMinutes % 1440) / 60)
  const minutes = totalMinutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m`
  return '<1m'
}

/**
 * One catalog entry for the checklist.
 *
 * `id` IS the `model_item_key` the host puts on the wire, so ticking an entry
 * genuinely selects that model — unlike earlier revisions of this contract,
 * which claimed Doubao routed on content and exposed an `upstreamRouted` flag.
 * That claim was wrong and the flag is gone.
 *
 * `reasoningLevels[].verified` is carried through from the host so a future
 * level the server adds can be surfaced as provisional; all three levels this
 * plugin currently ships are verified against the live client.
 */
export interface DoubaoReasoningLevelEntry {
  id: string
  name: string
  /** Doubao's ordinal; sent as `reasoning_effort` and `need_deep_think - 10000`. */
  level: number
  /** True when the value was observed on a real request. */
  verified: boolean
}

/**
 * A billing-multiplier or campaign tag, verbatim from the client menu.
 *
 * DISPLAY ONLY: the plugin has no billing relationship and cannot verify what
 * the server charges. Showing the client's own claim, attributed, is honest;
 * computing or rounding it would not be.
 */
export interface DoubaoRateTag {
  text: string
  kind: 'ratio' | 'promo'
}

/**
 * The multiplier part of a rate tag: `"限时优惠 0.01x"` → `"0.01x"`.
 *
 * Campaign labels around the multiplier make the tag long; the multiplier is
 * the actual number the user wants to see. The full text remains available as
 * a tooltip, so nothing about the claim is hidden.
 */
export function rateMultiplierOf(rate: DoubaoRateTag | null): string | null {
  if (rate === null) return null
  const match = /([\d.]+x)/i.exec(rate.text)
  return match?.[1] ?? rate.text
}

export interface DoubaoModelEntry {
  /** The real `model_item_key`, verbatim. */
  id: string
  name: string
  /** Status badge from the desktop app ("0921 新版", "即将下线"), else null. */
  badge: string | null
  /** Billing-multiplier / campaign tag from the client menu, else null. */
  rate: DoubaoRateTag | null
  reasoningLevels: DoubaoReasoningLevelEntry[]
}

/** The catalog payload the checklist reads. */
export interface DoubaoCatalogView {
  ok: boolean
  models: DoubaoModelEntry[]
  error: string | null
}

/** Host-side route serving the catalog for the checklist. */
export const DOUBAO_CATALOG_PATH = '/plugins/dsh-connect-doubao/catalog'

/**
 * The Host-side settings WRITE route.
 *
 * The card cannot persist through its injected `settingsScope`: on this host
 * line `set()` resolves successfully and stores nothing (see
 * `DoubaoQuotaCard.persistField`). This endpoint does the write in the Host
 * process with `settings.mutate` — the path `dsh-connect-workbuddy` and
 * `dsh-connect-trae` also use.
 */
export const DOUBAO_SAVE_PATH = '/plugins/dsh-connect-doubao/__save'

/** Route serving (and triggering) the daily check-in. */
export const DOUBAO_CHECKIN_PATH = '/plugins/dsh-connect-doubao/checkin'

/** What `GET/POST {DOUBAO_CHECKIN_PATH}` returns. */
export interface DoubaoCheckinAccountView {
  accountId: string
  checkedIn: boolean
  date: string
  continuousDays: number
  rewardAmount: number
  rewardType: string
  at: number
}

export interface DoubaoCheckinView {
  ok: boolean
  accounts: DoubaoCheckinAccountView[]
  fromCache: boolean
  error: string | null
}

/** Settings field holding the ticked entry ids. */
export const DOUBAO_ENABLED_MODELS_FIELD = 'enabledModelIds'

/**
 * Read the ticked ids out of a settings snapshot.
 *
 * A snapshot that has never been saved carries `undefined`, which means "never
 * configured" — NOT "nothing ticked". The caller seeds the draft from the
 * catalog in that case so a first-time user sees a usable, fully-ticked list
 * rather than an empty one they might mistake for a bug.
 */
export function enabledModelIdsOf(configured: unknown): string[] | undefined {
  const value = (configured as { enabledModelIds?: unknown } | undefined)?.enabledModelIds
  if (!Array.isArray(value)) return undefined
  return value.filter((entry): entry is string => typeof entry === 'string')
}

/** Settings field holding the tool-emulation switch. */
export const DOUBAO_TOOL_EMULATION_FIELD = 'toolEmulation'

/** Settings field holding per-model context-window overrides (tokens). */
export const DOUBAO_CONTEXT_LIMITS_FIELD = 'contextLimits'

/** Settings fields for the session-title prefix. */
export const DOUBAO_TITLE_PREFIX_ENABLED_FIELD = 'titlePrefixEnabled'
export const DOUBAO_TITLE_PREFIX_FIELD = 'titlePrefix'

/** Read the title-prefix settings (default off). */
export function titlePrefixOf(configured: unknown): { enabled: boolean; prefix: string } {
  const raw = configured as { titlePrefixEnabled?: unknown; titlePrefix?: unknown } | undefined
  return {
    enabled: raw?.titlePrefixEnabled === true,
    prefix: typeof raw?.titlePrefix === 'string' ? raw.titlePrefix : '',
  }
}

/**
 * The built-in context window a model gets when the user sets no override.
 *
 * Mirrors `DOUBAO_CONTEXT_WINDOW` in `doubao-catalog.ts` (server-side); the
 * client cannot import that module, so the value is pinned here. Keep in sync.
 */
export const DOUBAO_DEFAULT_CONTEXT_WINDOW = 128_000

/**
 * Render a token count the way Doubao labels windows: `128000` → `"128k"`,
 * `1000000` → `"1M"`. Whole M takes precedence over k when exact.
 */
export function formatContextLimit(tokens: number): string {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`
  if (tokens >= 1000 && tokens % 1000 === 0) return `${tokens / 1000}k`
  return String(tokens)
}

/**
 * Parse a user-typed context limit: `"128k"`/`"128K"` → 128000, `"1M"`/`"1m"` →
 * 1000000, a plain number is tokens as-is. Returns `undefined` when the input is
 * not a recognisable limit (caller reports invalid input).
 */
export function parseContextLimitInput(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === '') return undefined
  const m = /^(\d+(?:\.\d+)?)([km])?$/.exec(trimmed)
  if (m === null) return undefined
  const base = Number(m[1])
  if (!Number.isFinite(base) || base <= 0) return undefined
  const unit = m[2]
  if (unit === 'k') return Math.round(base * 1000)
  if (unit === 'm') return Math.round(base * 1_000_000)
  return Math.round(base)
}

/**
 * Read the per-model context-window overrides out of a settings snapshot.
 *
 * Mirrors the server-side `contextLimitsOf`: only positive finite numbers
 * survive, and anything else in the map is dropped rather than poisoning the
 * request's `input_token_limit`.
 */
export function contextLimitsOf(configured: unknown): Record<string, number> {
  const value = (configured as { contextLimits?: unknown } | undefined)?.contextLimits
  if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, number> = {}
  for (const [modelId, tokens] of Object.entries(value as Record<string, unknown>)) {
    if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0) out[modelId] = Math.round(tokens)
  }
  return out
}

/**
 * Read the tool-emulation switch out of a settings snapshot.
 *
 * `undefined` (never saved) means OFF — the emulation is opt-in, so an
 * unconfigured install must not silently start letting the model touch files.
 */
export function toolEmulationOf(configured: unknown): boolean {
  const value = (configured as { toolEmulation?: unknown } | undefined)?.toolEmulation
  return value === true
}

/** Clamp a percentage into the 0-100 range the bars render. */
export function clampPercent(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

/* ------------------------------------------------------------------ *
 * Session
 * ------------------------------------------------------------------ */

/** Host route that reports the session and runs a browser sign-in on POST. */
export const DOUBAO_AUTH_PATH = '/plugins/dsh-connect-doubao/auth'

/**
 * Payload `GET|POST {DOUBAO_AUTH_PATH}` returns. Counts and instants only.
 *
 * No `mode`: the plugin has exactly one way in (a browser QR scan), so the card
 * has nothing to choose between and no field to branch on.
 */
export interface DoubaoAuthView {
  ok: boolean
  signedIn: boolean
  /** Epoch ms of the server-side session expiry, or null when unknown. */
  expiresAt: number | null
  daysLeft: number | null
  detail: string | null
}

/** Host route listing and managing accounts. */
export const DOUBAO_ACCOUNTS_PATH = '/plugins/dsh-connect-doubao/accounts'

/** Non-secret metadata for one signed-in account. */
export interface DoubaoAccountEntryView {
  /** Opaque id — used only in route requests, never displayed. */
  id: string
  /** User-chosen label, e.g. 「豆包账号 1」. */
  label: string
  /** Epoch ms when the session was saved. */
  savedAt: number
}

/** Payload `GET|POST {DOUBAO_ACCOUNTS_PATH}` returns. Metadata only. */
export interface DoubaoAccountsView {
  ok: boolean
  accounts: DoubaoAccountEntryView[]
  activeId: string | null
  /** For a session-scoped read: the account bound to that DSH session. */
  binding?: { accountId: string; locked: boolean } | undefined
  /** The account id serving the session (binding or global active). */
  sessionAccountId?: string | null
  /** Non-secret explanation of a failed action, or null. */
  error: string | null
}

/* ------------------------------------------------------------------ *
 * Session & token stats
 * ------------------------------------------------------------------ */

/** Host route serving runtime session & token usage statistics. */
export const DOUBAO_STATS_PATH = '/plugins/dsh-connect-doubao/stats'

export interface DoubaoContextWindowUsageView {
  systemPrompt: number
  messages: number
  skills: number
  tools: number
  totalWindowSize: number
  totalUsed: number
}

export interface DoubaoModelStatsView {
  model: string
  requests: number
  succeeded: number
  failed: number
  promptTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
}

export interface DoubaoSessionStatsEntryView {
  sessionKey: string
  lastModel: string
  turns: number
  continuations: number
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  lastTtftMs: number | null
  lastTps: number | null
  lastActiveAt: number
}

export interface DoubaoSessionTpsView {
  sessionId: string
  tps: number | null
  lastTps: number | null
  turns: number
  lastActiveAt: number
}

export interface DoubaoLastTurnStatsView {
  at: number
  model: string
  stream: boolean
  continuation: boolean
  promptTokens: number
  uncachedInputTokens: number
  cachedInputTokens: number
  completionTokens: number
  reasoningTokens: number
  totalTokens: number
  ttftMs: number | null
  durationMs: number
  decodeMs: number
  tps: number | null
  upstreamContextWindow: DoubaoContextWindowUsageView | null
  upstreamFirstPacketMs: number | null
  upstreamAckMs: number | null
}

export interface DoubaoStatsView {
  ok: boolean
  startedAt: number
  updatedAt: number
  activeConversations: number
  totals: {
    requests: number
    succeeded: number
    failed: number
    continuations: number
    promptTokens: number
    uncachedInputTokens: number
    cachedInputTokens: number
    completionTokens: number
    reasoningTokens: number
    totalTokens: number
    cacheHitRate: number | null
    avgTtftMs: number | null
    avgTps: number | null
    totalDurationMs: number
    decodeMs: number
    decodeTokens: number
  }
  byModel: DoubaoModelStatsView[]
  sessions: DoubaoSessionStatsEntryView[]
  bySessionId: DoubaoSessionTpsView[]
  lastTurn: DoubaoLastTurnStatsView | null
}

/** Format large token totals compactly for the card UI. */
export function formatCompactTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`
  return Math.round(value).toLocaleString('en-US')
}