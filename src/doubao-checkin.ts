/**
 * Doubao daily check-in (「签到」), tracked PER ACCOUNT.
 *
 * ## The endpoint
 *
 * `POST /alice/ug/campaign/landing/checkin` with a one-field body
 * `{"scene":"pc_incentive_task_mvp_v3"}`. The response reports what happened:
 *
 *   {"checked_in":true,"checkin_date":"2026-12-01","continuous_days":1,
 *    "idempotent":false,"reward_amount":200,"reward_code":"quota_grant",
 *    "reward_status":3,"reward_type":"quota_grant"}
 *
 * `idempotent:true` means this account had already checked in today — the call
 * is safe to repeat, but a second request on the same day is skipped entirely
 * (the user's requirement: do not touch an account that already signed today).
 *
 * ## Per-account state
 *
 * Every saved account has its own record, keyed by the account id, because
 * check-in is a per-account entitlement: account A signing in must not make the
 * card claim that account B also did. The card renders one status + button per
 * account row.
 *
 * ## Why there is no "status" probe
 *
 * `ug/campaign/landing/get` returns EMPTY landing cards in this build
 * (`landing_cards: []`, measured 2026-12-01), so it cannot tell us whether
 * today is already claimed. The checkin response itself is the only reliable
 * signal, which is why the result is recorded and re-used.
 *
 * @module dsh-connect-doubao/checkin
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildHeaders, buildQueryUrl, clientParam } from './doubao-upstream.ts'
import { DOUBAO_SIGN_DEFAULTS, signUrl } from './doubao-abogus.ts'
import { runCheckinViaPage } from './doubao-checkin-cdp.ts'
import type { DoubaoCredentials } from './doubao-auth.ts'

/** The check-in endpoint. */
const CHECKIN_ENDPOINT = 'https://www.doubao.com/alice/ug/campaign/landing/checkin'

/** Campaign card listing — tells us the CURRENT card_id and whether claimable. */
const LANDING_GET_ENDPOINT = 'https://www.doubao.com/alice/ug/campaign/landing/get'

/** Campaign event report — the activation + click handshake the client sends. */
const LANDING_REPORT_ENDPOINT = 'https://www.doubao.com/alice/ug/campaign/landing/report'

/** The scene the desktop client sends. */
const CHECKIN_SCENE = 'pc_incentive_task_mvp_v3'

/** What one check-in attempt produced. */
export interface DoubaoCheckinResult {
  /** True when today is now claimed (freshly, or it already was). */
  checkedIn: boolean
  /** The check-in date as the server reported it (`YYYY-MM-DD`). */
  checkinDate: string
  /** Consecutive days, as reported. */
  continuousDays: number
  /** True when the server says this was a repeat for today. */
  idempotent: boolean
  /** Reward credits, when the server granted any. */
  rewardAmount: number
  /** Reward kind, e.g. `quota_grant`. */
  rewardType: string
  /** Epoch ms when this attempt ran. */
  at: number
}

/** One account's check-in record. */
export interface DoubaoCheckinRecord {
  /** `YYYY-MM-DD` of the last claimed day, or an empty string. */
  lastCheckinDate: string
  /** The last result, for the card to render without a new request. */
  last: DoubaoCheckinResult | null
}

/** Persisted state: one record per account id. */
export interface DoubaoCheckinState {
  version: 1
  /** account id → record. */
  accounts: Record<string, DoubaoCheckinRecord>
}

/** An empty record. */
export function emptyRecord(): DoubaoCheckinRecord {
  return { lastCheckinDate: '', last: null }
}

/** Where the state lives (next to the other plugin files, not a credential). */
export function checkinStatePath(): string {
  return join(homedir(), '.dsh', 'dsh-connect-doubao-checkin.json')
}

/**
 * Read the persisted state; a missing or corrupt file reads as empty.
 *
 * A LEGACY flat file (`{lastCheckinDate, last}`) is not attributed to any
 * account — the old shape predates per-account tracking, and guessing which
 * account it belonged to would either skip a real check-in or claim one that
 * never happened. Ignoring it costs at most one idempotent request per account.
 */
export function readCheckinState(path: string = checkinStatePath()): DoubaoCheckinState {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as {
      version?: unknown
      accounts?: unknown
    }
    if (parsed?.version !== 1 || parsed.accounts === null || typeof parsed.accounts !== 'object') {
      return { version: 1, accounts: {} }
    }
    const accounts: Record<string, DoubaoCheckinRecord> = {}
    for (const [id, raw] of Object.entries(parsed.accounts as Record<string, unknown>)) {
      if (raw === null || typeof raw !== 'object') continue
      const record = raw as Partial<DoubaoCheckinRecord>
      const date = typeof record.lastCheckinDate === 'string' ? record.lastCheckinDate : ''
      const last = record.last !== null && typeof record.last === 'object'
        ? (record.last as DoubaoCheckinResult)
        : null
      accounts[id] = { lastCheckinDate: date, last }
    }
    return { version: 1, accounts }
  } catch {
    return { version: 1, accounts: {} }
  }
}

/** Persist atomically (write-temp-then-rename). */
export function writeCheckinState(state: DoubaoCheckinState, path: string = checkinStatePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

/** One account's record from a loaded state. */
export function recordFor(state: DoubaoCheckinState, accountId: string): DoubaoCheckinRecord {
  return state.accounts[accountId] ?? emptyRecord()
}

/** Today in the machine's local zone as `YYYY-MM-DD`. */
export function localDateKey(now = Date.now()): string {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** True when this record says today is already claimed. */
export function isCheckedInToday(record: DoubaoCheckinRecord, now = Date.now()): boolean {
  return record.lastCheckinDate !== '' && record.lastCheckinDate === localDateKey(now)
}

/**
 * Perform (or skip) today's check-in for ONE account.
 *
 * Returns the previous result WITHOUT any network call when today is already
 * recorded for this account — that is the "don't touch an account that already
 * signed today" requirement. A failed request is NOT recorded, so the next tick
 * retries.
 */
export async function runDoubaoCheckin(
  credentials: DoubaoCredentials,
  options: {
    now?: number
    statePath?: string
    force?: boolean
    usePage?: boolean
    /** Which account this request belongs to; `''` when unknown. */
    accountId?: string
  } = {},
): Promise<{ result: DoubaoCheckinResult | null; skipped: boolean; error: string | null }> {
  const now = options.now ?? Date.now()
  const statePath = options.statePath ?? checkinStatePath()
  const accountId = options.accountId ?? ''
  const state = readCheckinState(statePath)
  const record = recordFor(state, accountId)
  if (options.force !== true && isCheckedInToday(record, now)) {
    return { result: record.last, skipped: true, error: null }
  }
  const url = buildQueryUrl(CHECKIN_ENDPOINT, credentials.pairs.get('msToken'), null, true)
  const headers = buildHeaders(credentials, {
    'content-type': 'application/json',
    accept: 'application/json, text/plain, */*',
  }, null)
  delete headers['last-event-id']
  /**
   * THE FULL CLIENT HANDSHAKE.
   *
   * A bare `/landing/checkin` call is not enough: measured 2026-12-03, it answers
   * `710010702` even with a valid signature, the current `card_id`, and verbatim
   * captured headers. The desktop client performs four steps and only then claims:
   *
   *   1. `/landing/report` `cold_start` — activation evidence (the same
   *      "report activity first, then claim" discipline dsh-zcode-startplan
   *      documents for its own campaign);
   *   2. `/landing/get` — the CURRENT card, whose `card_id` is re-minted per
   *      request (so a captured id is always stale);
   *   3. `/landing/report` with `biz_event_name: 'check_in'` and that card id —
   *      the click the server expects before the claim;
   *   4. `/landing/checkin` — the claim itself.
   *
   * Every call is signed with `a_bogus`, which is what makes this endpoint family
   * reachable at all: without it `/landing/get` also answers `710010702`.
   */
  const post = async (endpoint: string, payload: unknown): Promise<Record<string, unknown> | null> => {
    const body = JSON.stringify(payload)
    const unsigned = buildQueryUrl(endpoint, credentials.pairs.get('msToken'), null, true)
    const signed = signUrl(unsigned, body, {
      userAgent: String(headers['user-agent'] ?? headers['User-Agent'] ?? ''),
      aid: Number(clientParam('aid')),
      pageId: DOUBAO_SIGN_DEFAULTS.pageId,
      sdkVersion: DOUBAO_SIGN_DEFAULTS.sdkVersion,
    })
    try {
      const res = await fetch(signed, { method: 'POST', headers, body })
      if (!res.ok) return null
      return await res.json() as Record<string, unknown>
    } catch {
      return null
    }
  }

  // 1) activation evidence
  await post(LANDING_REPORT_ENDPOINT, { event_type: 'cold_start', biz_event_name: 'cold_start' })

  // 2) the current card (its card_id changes per request)
  const landing = await post(LANDING_GET_ENDPOINT, {})
  if (landing === null) {
    // A failed card read is NOT "nothing to claim" — report it so the caller (and
    // the scheduler) can retry instead of silently marking the day done.
    return { result: null, skipped: false, error: 'checkin handshake failed: campaign card unavailable' }
  }
  const cards = ((landing.data as { landing_cards?: Array<Record<string, unknown>> } | undefined)?.landing_cards) ?? []
  const card = cards.find((entry) => {
    const buttons = Array.isArray(entry.buttons) ? entry.buttons as Array<Record<string, unknown>> : []
    return buttons.some((button) => button.button_id === 'checkin')
  })
  if (card === undefined) {
    // No claimable card: today is already claimed, or nothing is on offer.
    return { result: null, skipped: true, error: null }
  }

  // 3) click report with the CURRENT card id
  const cardId = typeof card.card_id === 'string' ? card.card_id : ''
  if (cardId !== '') {
    await post(LANDING_REPORT_ENDPOINT, {
      event_type: 'user_operate',
      biz_event_name: 'check_in',
      card_event: {
        card_id: cardId,
        button_id: 'checkin',
        event_id: String(Date.now()) + '-' + Math.random().toString(36).slice(2, 10),
      },
    })
  }

  // 4) claim
  const payload = await post(CHECKIN_ENDPOINT, { scene: CHECKIN_SCENE })
  if (payload === null) {
    return { result: null, skipped: false, error: 'checkin request failed' }
  }
  return finishCheckin(payload, now, statePath, accountId)
}

/** Turn one server response into a result and persist a claimed day. */
function finishCheckin(
  payload: Record<string, unknown>,
  now: number,
  statePath: string,
  accountId: string,
): { result: DoubaoCheckinResult | null; skipped: boolean; error: string | null } {
  if (payload?.code !== 0) {
    return {
      result: null,
      skipped: false,
      error: `code ${String(payload?.code)}: ${String(payload?.msg ?? '')}`,
    }
  }
  const data = (payload?.data ?? {}) as Record<string, unknown>
  const result: DoubaoCheckinResult = {
    checkedIn: data.checked_in === true,
    checkinDate: typeof data.checkin_date === 'string' ? data.checkin_date : localDateKey(now),
    continuousDays: typeof data.continuous_days === 'number' ? data.continuous_days : 0,
    idempotent: data.idempotent === true,
    rewardAmount: typeof data.reward_amount === 'number' ? data.reward_amount : 0,
    rewardType: typeof data.reward_type === 'string' ? data.reward_type : '',
    at: now,
  }
  // Record only a claimed day: a failed/odd response must be retried next tick.
  if (result.checkedIn) {
    try {
      const state = readCheckinState(statePath)
      state.accounts[accountId] = { lastCheckinDate: localDateKey(now), last: result }
      writeCheckinState(state, statePath)
    } catch {
      // A write failure costs one extra idempotent call tomorrow; never fatal.
    }
  }
  return { result, skipped: false, error: null }
}
