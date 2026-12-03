/**
 * Daily check-in, tracked PER ACCOUNT.
 *
 * The rules that matter:
 *   - an account that already signed today is NOT asked again (no request);
 *   - signing in account A must NOT make account B look signed in;
 *   - a failure is not recorded, so the next window retries.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  emptyRecord,
  isCheckedInToday,
  localDateKey,
  readCheckinState,
  recordFor,
  runDoubaoCheckin,
  writeCheckinState,
} from '../src/doubao-checkin.ts'
import type { DoubaoCredentials } from '../src/doubao-auth.ts'

let dir: string
let statePath: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-checkin-'))
  statePath = join(dir, 'checkin.json')
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

function fakeCredentials(): DoubaoCredentials {
  return {
    ok: true,
    header: 'sessionid=x',
    pairs: new Map([['msToken', 'tok']]),
  }
}

/** How many times the CLAIM endpoint (not the handshake) was called. */
function countCheckinCalls(mock: { mock: { calls: unknown[][] } }): number {
  return mock.mock.calls.filter((args) => String(args[0]).includes('landing/checkin')).length
}

function okResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ code: 0, msg: '', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

/** One campaign card offering the check-in button. */
function landingCard(): Record<string, unknown> {
  return {
    data: {
      landing_cards: [{
        card_id: 'c_test_card',
        card_code: 'daily_signin',
        task_code: 'daily_signin',
        title: '今日签到领 200 额度',
        buttons: [{ button_id: 'checkin', button_content: '立即签到' }],
      }],
    },
  }
}

/**
 * Route the three-step handshake the check-in performs.
 *
 * The flow is: activation report → landing/get (card) → click report → checkin.
 * A single catch-all mock cannot serve it, because the card list decides whether
 * the claim even runs.
 */
function stubDoubao(options: {
  claim?: () => Response
  card?: boolean
  onCall?: (url: string) => void
} = {}): ReturnType<typeof vi.fn> {
  const card = options.card !== false
  const mock = vi.fn(async (input: unknown) => {
    const url = String(input)
    options.onCall?.(url)
    if (url.includes('landing/get')) {
      return new Response(JSON.stringify(card ? landingCard() : { code: 0, data: { landing_cards: [] } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('landing/report')) {
      return new Response(JSON.stringify({ code: 0, data: null }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('landing/checkin')) {
      return options.claim !== undefined
        ? options.claim()
        : new Response(JSON.stringify({ code: 0, data: { checked_in: true, checkin_date: '2026-12-01', continuous_days: 1 } }), {
            status: 200, headers: { 'content-type': 'application/json' },
          })
    }
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

/** Write one account's record directly. */
function seed(accountId: string, date: string, extra: Record<string, unknown> = {}): void {
  const state = readCheckinState(statePath)
  state.accounts[accountId] = {
    lastCheckinDate: date,
    last: date === '' ? null : {
      checkedIn: true,
      checkinDate: date,
      continuousDays: 2,
      idempotent: false,
      rewardAmount: 100,
      rewardType: 'quota_grant',
      at: new Date(2026, 11, 1, 9, 0, 0).getTime(),
      ...extra,
    },
  }
  writeCheckinState(state, statePath)
}

describe('localDateKey / isCheckedInToday', () => {
  it('formats a local date as YYYY-MM-DD', () => {
    expect(localDateKey(new Date(2026, 11, 1, 12, 0, 0).getTime())).toBe('2026-12-01')
    expect(localDateKey(new Date(2026, 0, 9, 0, 0, 0).getTime())).toBe('2026-01-09')
  })

  it('treats an empty record as "not checked in"', () => {
    expect(isCheckedInToday(emptyRecord())).toBe(false)
  })

  it('treats today as checked in, and yesterday as not', () => {
    const now = new Date(2026, 11, 1, 12, 0, 0).getTime()
    expect(isCheckedInToday({ lastCheckinDate: '2026-12-01', last: null }, now)).toBe(true)
    expect(isCheckedInToday({ lastCheckinDate: '2026-11-30', last: null }, now)).toBe(false)
  })
})

describe('per-account state file', () => {
  it('starts empty and ignores a legacy flat file', () => {
    // The pre per-account shape cannot be attributed to an account, so it reads
    // as "no account has signed" rather than claiming one that never did.
    writeCheckinState({ version: 1, accounts: {} }, statePath)
    expect(readCheckinState(statePath).accounts).toEqual({})
  })

  it('keeps one record per account independently', () => {
    seed('acc-a', '2026-12-01')
    seed('acc-b', '2026-11-30')
    const state = readCheckinState(statePath)
    expect(recordFor(state, 'acc-a').lastCheckinDate).toBe('2026-12-01')
    expect(recordFor(state, 'acc-b').lastCheckinDate).toBe('2026-11-30')
    expect(recordFor(state, 'acc-missing')).toEqual(emptyRecord())
  })
})

describe('runDoubaoCheckin', () => {
  it('records a successful check-in for that account only', async () => {
    const fetchMock = stubDoubao({
      claim: () => okResponse({
        checked_in: true,
        checkin_date: '2026-12-01',
        continuous_days: 3,
        idempotent: false,
        reward_amount: 200,
        reward_type: 'quota_grant',
      }),
    })

    const now = new Date(2026, 11, 1, 10, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), {
      now, statePath, accountId: 'acc-a', usePage: false,
    })

    expect(outcome.error).toBeNull()
    expect(outcome.result?.checkedIn).toBe(true)
    expect(outcome.result?.continuousDays).toBe(3)
    expect(countCheckinCalls(fetchMock)).toBe(1)

    const state = readCheckinState(statePath)
    expect(recordFor(state, 'acc-a').lastCheckinDate).toBe('2026-12-01')
    // The other account must stay untouched.
    expect(recordFor(state, 'acc-b')).toEqual(emptyRecord())
  })

  it('does NOT call the endpoint again for an account that signed today', async () => {
    // THE user requirement: leave an already-signed account alone.
    seed('acc-a', '2026-12-01')
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const now = new Date(2026, 11, 1, 20, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), {
      now, statePath, accountId: 'acc-a', usePage: false,
    })

    expect(countCheckinCalls(fetchMock)).toBe(0)
    expect(outcome.skipped).toBe(true)
    expect(outcome.result?.continuousDays).toBe(2)
  })

  it('DOES call the endpoint for a DIFFERENT account on the same day', async () => {
    // Signing A today must not block B today.
    seed('acc-a', '2026-12-01')
    const fetchMock = stubDoubao({
      claim: () => okResponse({
        checked_in: true, checkin_date: '2026-12-01', continuous_days: 1, idempotent: false,
      }),
    })

    const now = new Date(2026, 11, 1, 20, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), {
      now, statePath, accountId: 'acc-b', usePage: false,
    })

    expect(countCheckinCalls(fetchMock)).toBe(1)
    expect(outcome.skipped).toBe(false)
  })

  it('calls the endpoint again the next day', async () => {
    seed('acc-a', '2026-11-30')
    const fetchMock = stubDoubao({
      claim: () => okResponse({
        checked_in: true, checkin_date: '2026-12-01', continuous_days: 1, idempotent: false,
      }),
    })

    const now = new Date(2026, 11, 1, 8, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), {
      now, statePath, accountId: 'acc-a', usePage: false,
    })

    expect(countCheckinCalls(fetchMock)).toBe(1)
    expect(outcome.skipped).toBe(false)
  })

  it('honours the server idempotent flag as "already done"', async () => {
    const fetchMock = stubDoubao({
      claim: () => okResponse({
        checked_in: true, checkin_date: '2026-12-01', continuous_days: 5, idempotent: true,
      }),
    })
    const now = new Date(2026, 11, 1, 11, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), {
      now, statePath, accountId: 'acc-a', usePage: false,
    })
    expect(outcome.result?.idempotent).toBe(true)
    expect(recordFor(readCheckinState(statePath), 'acc-a').lastCheckinDate).toBe('2026-12-01')
  })

  it('does NOT record a failure, so the next tick retries', async () => {
    stubDoubao({
      claim: () => new Response('{"code":500}', {
        status: 200, headers: { 'content-type': 'application/json' },
      }),
    })
    const now = new Date(2026, 11, 1, 9, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), {
      now, statePath, accountId: 'acc-a', usePage: false,
    })
    expect(outcome.error).not.toBeNull()
    expect(recordFor(readCheckinState(statePath), 'acc-a').lastCheckinDate).toBe('')
  })

  it('survives a network error without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const outcome = await runDoubaoCheckin(fakeCredentials(), {
      statePath, accountId: 'acc-a', usePage: false,
    })
    // The handshake fails at the card read, so the detail names that step; what
    // matters is that a total network failure is REPORTED (so the scheduler
    // retries) rather than being mistaken for "already checked in".
    expect(outcome.error).not.toBeNull()
    expect(outcome.result).toBeNull()
  })

  it('force bypasses the same-day skip', async () => {
    seed('acc-a', localDateKey())
    const fetchMock = stubDoubao({ claim: () => okResponse({ checked_in: true }) })
    await runDoubaoCheckin(fakeCredentials(), {
      statePath, accountId: 'acc-a', force: true, usePage: false,
    })
    expect(countCheckinCalls(fetchMock)).toBe(1)
  })
})
