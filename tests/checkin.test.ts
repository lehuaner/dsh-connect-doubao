/**
 * Daily check-in.
 *
 * The rule the user cares about most: an account that already signed in today
 * must NOT be asked again — no request at all. That is enforced by the
 * persisted date, and pinned here.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isCheckedInToday,
  localDateKey,
  readCheckinState,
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

function okResponse(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ code: 0, msg: '', data }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}

describe('localDateKey / isCheckedInToday', () => {
  it('formats a local date as YYYY-MM-DD', () => {
    expect(localDateKey(new Date(2026, 11, 1, 12, 0, 0).getTime())).toBe('2026-12-01')
    expect(localDateKey(new Date(2026, 0, 9, 0, 0, 0).getTime())).toBe('2026-01-09')
  })

  it('treats an empty record as "not checked in"', () => {
    expect(isCheckedInToday({ lastCheckinDate: '', last: null })).toBe(false)
  })

  it('treats today as checked in, and yesterday as not', () => {
    const now = new Date(2026, 11, 1, 12, 0, 0).getTime()
    expect(isCheckedInToday({ lastCheckinDate: '2026-12-01', last: null }, now)).toBe(true)
    expect(isCheckedInToday({ lastCheckinDate: '2026-11-30', last: null }, now)).toBe(false)
  })
})

describe('runDoubaoCheckin', () => {
  it('records a successful check-in', async () => {
    const fetchMock = vi.fn(async () => okResponse({
      checked_in: true,
      checkin_date: '2026-12-01',
      continuous_days: 3,
      idempotent: false,
      reward_amount: 200,
      reward_type: 'quota_grant',
    }))
    vi.stubGlobal('fetch', fetchMock)

    const now = new Date(2026, 11, 1, 10, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), { now, statePath, usePage: false })

    expect(outcome.error).toBeNull()
    expect(outcome.skipped).toBe(false)
    expect(outcome.result?.checkedIn).toBe(true)
    expect(outcome.result?.continuousDays).toBe(3)
    expect(outcome.result?.rewardAmount).toBe(200)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const state = readCheckinState(statePath)
    expect(state.lastCheckinDate).toBe('2026-12-01')
    expect(state.last?.rewardAmount).toBe(200)
  })

  it('does NOT call the endpoint again on the same day', async () => {
    // THE user requirement: an account already signed today must be left alone.
    writeCheckinState({
      lastCheckinDate: '2026-12-01',
      last: {
        checkedIn: true, checkinDate: '2026-12-01', continuousDays: 2,
        idempotent: false, rewardAmount: 100, rewardType: 'quota_grant',
        at: new Date(2026, 11, 1, 9, 0, 0).getTime(),
      },
    }, statePath)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const now = new Date(2026, 11, 1, 20, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), { now, statePath, usePage: false })

    expect(fetchMock).not.toHaveBeenCalled()
    expect(outcome.skipped).toBe(true)
    expect(outcome.result?.continuousDays).toBe(2)
  })

  it('calls the endpoint again the next day', async () => {
    writeCheckinState({ lastCheckinDate: '2026-11-30', last: null }, statePath)
    const fetchMock = vi.fn(async () => okResponse({
      checked_in: true, checkin_date: '2026-12-01', continuous_days: 1, idempotent: false,
    }))
    vi.stubGlobal('fetch', fetchMock)

    const now = new Date(2026, 11, 1, 8, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), { now, statePath, usePage: false })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(outcome.skipped).toBe(false)
  })

  it('honours the server idempotent flag as "already done"', async () => {
    const fetchMock = vi.fn(async () => okResponse({
      checked_in: true, checkin_date: '2026-12-01', continuous_days: 5, idempotent: true,
    }))
    vi.stubGlobal('fetch', fetchMock)
    const now = new Date(2026, 11, 1, 11, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), { now, statePath, usePage: false })
    expect(outcome.result?.idempotent).toBe(true)
    expect(readCheckinState(statePath).lastCheckinDate).toBe('2026-12-01')
  })

  it('does NOT record a failure, so the next tick retries', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"code":500}', {
      status: 200, headers: { 'content-type': 'application/json' },
    })))
    const now = new Date(2026, 11, 1, 9, 0, 0).getTime()
    const outcome = await runDoubaoCheckin(fakeCredentials(), { now, statePath, usePage: false })
    expect(outcome.error).not.toBeNull()
    expect(readCheckinState(statePath).lastCheckinDate).toBe('')
  })

  it('survives a network error without throwing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline') }))
    const outcome = await runDoubaoCheckin(fakeCredentials(), { statePath, usePage: false })
    expect(outcome.error).toContain('offline')
    expect(outcome.result).toBeNull()
  })

  it('force bypasses the same-day skip', async () => {
    writeCheckinState({ lastCheckinDate: localDateKey(), last: null }, statePath)
    const fetchMock = vi.fn(async () => okResponse({ checked_in: true }))
    vi.stubGlobal('fetch', fetchMock)
    await runDoubaoCheckin(fakeCredentials(), { statePath, force: true, usePage: false })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
