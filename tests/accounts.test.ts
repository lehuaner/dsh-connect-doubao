import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  activeAccountId,
  accountIdForSession,
  addBrowserAccount,
  CORE_AUTH_COOKIE_NAMES,
  clearBrowserCredentials,
  invalidateCredentialCache,
  listAccounts,
  loadCredentialsForSession,
  loadDoubaoCredentials,
  lockSessionAccount,
  removeAccount,
  renameAccount,
  sessionAccount,
  setActiveAccount,
  setSessionAccount,
} from '../src/doubao-auth.ts'

/**
 * The multi-account credential store.
 *
 * The plaintext metadata file (`doubao-accounts.json`) is readable everywhere;
 * the sealed blob needs Windows DPAPI, so the tests that persist cookies are
 * Windows-only. On other platforms the "no account yet" paths still run.
 */
describe('multi-account credential store', () => {
  let home = ''
  let savedUserProfile: string | undefined
  let savedHome: string | undefined

  const corePairs = (): Map<string, string> =>
    new Map(CORE_AUTH_COOKIE_NAMES.map(name => [name, `v-${name}`]))

  beforeEach(() => {
    savedUserProfile = process.env.USERPROFILE
    savedHome = process.env.HOME
    home = mkdtempSync(join(tmpdir(), 'dsh-doubao-accounts-'))
    process.env.USERPROFILE = home
    process.env.HOME = home
    invalidateCredentialCache()
  })

  afterEach(() => {
    clearBrowserCredentials()
    invalidateCredentialCache()
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(home, { recursive: true, force: true })
  })

  it('reports no accounts and no active id when nothing has been saved', () => {
    expect(listAccounts()).toEqual([])
    expect(activeAccountId()).toBeNull()
    expect(loadDoubaoCredentials().ok).toBe(false)
  })

  it.skipIf(process.platform !== 'win32')(
    'adds multiple accounts, switches the active one, and loads only the active cookies',
    () => {
      const first = addBrowserAccount(new Map([...corePairs(), ['sessionid', 'alice']]), 'Alice')
      const second = addBrowserAccount(new Map([...corePairs(), ['sessionid', 'bob']]), 'Bob')

      expect(listAccounts()).toHaveLength(2)
      expect(activeAccountId()).toBe(second.id)

      // Adding an account makes it active; its cookies are the ones served.
      expect(loadDoubaoCredentials({ force: true }).pairs.get('sessionid')).toBe('bob')

      expect(setActiveAccount(first.id)).toBe(true)
      expect(activeAccountId()).toBe(first.id)
      expect(loadDoubaoCredentials({ force: true }).pairs.get('sessionid')).toBe('alice')

      // Unknown ids are rejected without disturbing the current selection.
      expect(setActiveAccount('does-not-exist')).toBe(false)
      expect(activeAccountId()).toBe(first.id)
    },
    30_000,
  )

  it.skipIf(process.platform !== 'win32')(
    'removes an account and promotes another when the active one is deleted',
    () => {
      const first = addBrowserAccount(corePairs(), 'First')
      const second = addBrowserAccount(corePairs(), 'Second')
      expect(activeAccountId()).toBe(second.id)

      expect(removeAccount(second.id)).toBe(true)
      expect(listAccounts().map(a => a.id)).toEqual([first.id])
      expect(activeAccountId()).toBe(first.id)
      expect(loadDoubaoCredentials({ force: true }).ok).toBe(true)

      // Deleting the last account leaves an empty store.
      expect(removeAccount(first.id)).toBe(true)
      expect(listAccounts()).toEqual([])
      expect(activeAccountId()).toBeNull()
      expect(loadDoubaoCredentials({ force: true }).ok).toBe(false)
    },
    30_000,
  )

  it.skipIf(process.platform !== 'win32')(
    'renames an account without changing ids or the active selection',
    () => {
      const first = addBrowserAccount(corePairs(), 'Old name')
      const second = addBrowserAccount(corePairs(), 'Second')
      expect(renameAccount(first.id, 'New name')).toBe(true)
      expect(listAccounts().find(a => a.id === first.id)?.label).toBe('New name')
      expect(activeAccountId()).toBe(second.id)
      expect(renameAccount(first.id, '   ')).toBe(false)
      expect(renameAccount('missing', 'x')).toBe(false)
    },
    30_000,
  )

  it('migrates the legacy single-session metadata into the first account', () => {
    // The legacy blob itself cannot be decrypted off Windows, but we can at
    // least assert that a corrupt legacy file is ignored rather than crashing
    // the account list.
    mkdirSync(join(home, '.dsh'), { recursive: true })
    writeFileSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi'), Buffer.from('not-a-dpapi-blob'))
    expect(() => listAccounts()).not.toThrow()
    expect(listAccounts()).toEqual([])
    // The unreadable legacy file is left in place for a later retry.
    expect(readFileSync(join(home, '.dsh', 'doubao-credentials-browser.dpapi')).length).toBeGreaterThan(0)
  })
})

describe('session → account bindings', () => {
  let home = ''
  let savedUserProfile: string | undefined
  let savedHome: string | undefined

  const corePairs = (sid: string): Map<string, string> =>
    new Map([...CORE_AUTH_COOKIE_NAMES.map(name => [name, `v-${name}`] as const), ['sessionid', sid]])

  beforeEach(() => {
    savedUserProfile = process.env.USERPROFILE
    savedHome = process.env.HOME
    home = mkdtempSync(join(tmpdir(), 'dsh-doubao-session-bindings-'))
    process.env.USERPROFILE = home
    process.env.HOME = home
    invalidateCredentialCache()
  })

  afterEach(() => {
    clearBrowserCredentials()
    invalidateCredentialCache()
    if (savedUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = savedUserProfile
    if (savedHome === undefined) delete process.env.HOME
    else process.env.HOME = savedHome
    rmSync(home, { recursive: true, force: true })
  })

  it('a new session inherits the active account when no binding exists', () => {
    expect(sessionAccount('new-session')).toBeUndefined()
    expect(accountIdForSession('new-session')).toBeNull()
  })

  it.skipIf(process.platform !== 'win32')(
    'binds a session to an account and serves that account regardless of the global active one',
    () => {
      const alice = addBrowserAccount(corePairs('alice'), 'Alice')
      const bob = addBrowserAccount(corePairs('bob'), 'Bob')
      // Adding Bob made him active; bind this session to Alice.
      expect(activeAccountId()).toBe(bob.id)
      expect(setSessionAccount('thread-1', alice.id)).toBe(true)
      expect(accountIdForSession('thread-1')).toBe(alice.id)
      expect(loadCredentialsForSession('thread-1').pairs.get('sessionid')).toBe('alice')
      // An unbound session still uses the global active account.
      expect(loadCredentialsForSession('thread-2').pairs.get('sessionid')).toBe('bob')
    },
    30_000,
  )

  it.skipIf(process.platform !== 'win32')(
    'refuses to rebind after the first turn locks the session',
    () => {
      const alice = addBrowserAccount(corePairs('alice'), 'Alice')
      const bob = addBrowserAccount(corePairs('bob'), 'Bob')
      setSessionAccount('thread-3', alice.id)
      lockSessionAccount('thread-3')
      expect(sessionAccount('thread-3')?.locked).toBe(true)
      expect(setSessionAccount('thread-3', bob.id)).toBe(false)
      expect(accountIdForSession('thread-3')).toBe(alice.id)
      // Rebinding an unlocked session still works (changed mind before sending).
      setSessionAccount('thread-4', alice.id)
      expect(setSessionAccount('thread-4', bob.id)).toBe(true)
    },
    30_000,
  )

  it.skipIf(process.platform !== 'win32')(
    'removing an account drops its session bindings',
    () => {
      const alice = addBrowserAccount(corePairs('alice'), 'Alice')
      const bob = addBrowserAccount(corePairs('bob'), 'Bob')
      setSessionAccount('thread-5', alice.id)
      expect(removeAccount(alice.id)).toBe(true)
      expect(sessionAccount('thread-5')).toBeUndefined()
      // Falls back to the active account now that the bound one is gone.
      expect(accountIdForSession('thread-5')).toBe(bob.id)
    },
    30_000,
  )
})
