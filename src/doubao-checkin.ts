/**
 * Doubao daily check-in (「签到」).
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
import { buildHeaders, buildQueryUrl } from './doubao-upstream.ts'
import { runCheckinViaPage } from './doubao-checkin-cdp.ts'
import type { DoubaoCredentials } from './doubao-auth.ts'

/** The check-in endpoint. */
const CHECKIN_ENDPOINT = 'https://www.doubao.com/alice/ug/campaign/landing/checkin'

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

/** Persisted state: the last successful check-in, so a second call is skipped. */
export interface DoubaoCheckinState {
  /** `YYYY-MM-DD` of the last claimed day, or an empty string. */
  lastCheckinDate: string
  /** The last result, for the card to render without a new request. */
  last: DoubaoCheckinResult | null
}

/** Where the state lives (next to the other plugin files, not a credential). */
export function checkinStatePath(): string {
  return join(homedir(), '.dsh', 'dsh-connect-doubao-checkin.json')
}

/** Read the persisted state; a missing or corrupt file reads as "never". */
export function readCheckinState(path: string = checkinStatePath()): DoubaoCheckinState {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<DoubaoCheckinState>
    const date = typeof parsed.lastCheckinDate === 'string' ? parsed.lastCheckinDate : ''
    const last = parsed.last !== null && typeof parsed.last === 'object'
      ? (parsed.last as DoubaoCheckinResult)
      : null
    return { lastCheckinDate: date, last }
  } catch {
    return { lastCheckinDate: '', last: null }
  }
}

/** Persist atomically (write-temp-then-rename). */
export function writeCheckinState(state: DoubaoCheckinState, path: string = checkinStatePath()): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(temp, path)
}

/** Today in the machine's local zone as `YYYY-MM-DD`. */
export function localDateKey(now = Date.now()): string {
  const d = new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** True when the persisted state says today is already claimed. */
export function isCheckedInToday(state: DoubaoCheckinState, now = Date.now()): boolean {
  return state.lastCheckinDate !== '' && state.lastCheckinDate === localDateKey(now)
}

/**
 * Perform (or skip) today's check-in.
 *
 * Returns the previous result WITHOUT any network call when today is already
 * recorded — that is the "don't touch an account that already signed today"
 * requirement. A failed request is NOT recorded, so the next tick retries.
 */
export async function runDoubaoCheckin(
  credentials: DoubaoCredentials,
  options: { now?: number; statePath?: string; force?: boolean; usePage?: boolean } = {},
): Promise<{ result: DoubaoCheckinResult | null; skipped: boolean; error: string | null }> {
  const now = options.now ?? Date.now()
  const statePath = options.statePath ?? checkinStatePath()
  const state = readCheckinState(statePath)
  if (options.force !== true && isCheckedInToday(state, now)) {
    return { result: state.last, skipped: true, error: null }
  }
  const url = buildQueryUrl(CHECKIN_ENDPOINT, credentials.pairs.get('msToken'), null, true)
  const headers = buildHeaders(credentials, {
    'content-type': 'application/json',
    accept: 'application/json, text/plain, */*',
  }, null)
  delete headers['last-event-id']
  /**
   * TRY THE REAL PAGE FIRST.
   *
   * This endpoint is guarded by the `a_bogus` signature, which only the official
   * page can compute. A direct HTTP call returns `710010702 系统错误` no matter
   * how the query is shaped (measured across three parameter variants,
   * 2026-12-02). Running the fetch inside the signed-in page lets it sign itself.
   */
  let payloadFromPage: Record<string, unknown> | null = null
  // `usePage` is opt-in so tests (and hosts without a debugging port) go straight
  // to the HTTP path instead of probing CDP on every call.
  if (options.usePage !== false) {
    const viaPage = await runCheckinViaPage()
    if (viaPage.error === null && viaPage.body !== null) {
      payloadFromPage = viaPage.body
    }
  }
  if (payloadFromPage !== null) {
    return finishCheckin(payloadFromPage, now, statePath)
  }

  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ scene: CHECKIN_SCENE }),
    })
  } catch (error: unknown) {
    return { result: null, skipped: false, error: (error as Error)?.message ?? 'network error' }
  }
  if (!response.ok) {
    return { result: null, skipped: false, error: `HTTP ${String(response.status)}` }
  }
  let payload: any
  try {
    payload = await response.json()
  } catch {
    return { result: null, skipped: false, error: 'checkin response is not JSON' }
  }
  return finishCheckin(payload as Record<string, unknown>, now, statePath)
}

/** Turn one server response into a result and persist a claimed day. */
function finishCheckin(
  payload: Record<string, unknown>,
  now: number,
  statePath: string,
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
      writeCheckinState({ lastCheckinDate: localDateKey(now), last: result }, statePath)
    } catch {
      // A write failure costs one extra idempotent call tomorrow; never fatal.
    }
  }
  return { result, skipped: false, error: null }
}
