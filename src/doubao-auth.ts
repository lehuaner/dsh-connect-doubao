/**
 * Doubao credentials — the sealed browser sessions, and the DPAPI helper under them.
 *
 * WHY THERE IS ONLY ONE SOURCE
 *
 * This module used to decrypt the desktop client's cookie jar: read the DPAPI
 * master key out of `<User Data>\Local State`, open
 * `<User Data>\Default\Network\Cookies` as SQLite, AES-GCM each `v10` value and
 * strip Chrome's host-binding prefix. It was removed, not merely deprecated,
 * because of a defect that no amount of care could fix from outside the app:
 *
 *   the client holds `Default\Network\Cookies` with an EXCLUSIVE lock while it
 *   runs, and this plugin exists precisely for an account whose app IS running.
 *   So the live read failed in the normal case, the code fell back to a 12-hour
 *   sealed copy, and once the server rotated the session every request was
 *   rejected upstream — with a local state that still looked "signed in", and
 *   therefore no local explanation for the user.
 *
 * The browser sign-in in `./doubao-auth-browser.ts` has neither of those
 * failure modes: it captures the cookies over CDP from a dedicated Chromium
 * profile, so there is no lock to lose, and what this module seals is exactly
 * what was just captured, so there is no stale copy to prefer.
 *
 * MULTIPLE ACCOUNTS
 *
 * Every sign-in is sealed as its own entry in ONE DPAPI-sealed account store.
 * The store also holds a plaintext list of account metadata (opaque id, user
 * label, timestamps) so the card can list accounts WITHOUT decrypting any
 * cookie. The ACTIVE account id lives in the same plaintext sidecar; every
 * `loadDoubaoCredentials()` call serves only that account, so adding a second
 * account can never silently switch which cookies go upstream.
 *
 * A pre-multi-account install has a single `doubao-credentials-browser.dpapi`
 * file with the old `{savedAt, source, header, pairs}` shape. On first use it is
 * migrated into the new store as a labelled account and the old file removed,
 * so an upgrade keeps the user signed in and a downgrade is not silently
 * supported (the store is authoritative).
 *
 * SECURITY: cookie values live in this process's memory and inside the DPAPI
 * seal (current-user scope), which no other Windows account and no other machine
 * can open. Nothing here is logged, and nothing leaves except the outbound
 * request's `Cookie:` header.
 *
 * @module dsh-connect-doubao/auth
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, rmSync, mkdtempSync, renameSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'

export interface DoubaoCredentials {
  /** Cookie pairs ready for a `Cookie:` header. */
  header: string
  /** Individual pairs, for selective use (e.g. msToken in a query string). */
  pairs: Map<string, string>
  /** True when a usable session was loaded. */
  ok: boolean
  /** Human-readable reason when `ok` is false. Never contains a secret. */
  reason?: string
  /**
   * The account id these cookies came from, when loaded for a specific account.
   * Lets break/revoke paths re-load the SAME account without a session id.
   */
  accountId?: string
}

/**
 * How long a loaded session stays in the process cache.
 *
 * Not a security boundary: DPAPI unprotect costs a PowerShell child process, and
 * every upstream call wants the header, so the cache is what keeps a chat turn
 * from spawning one process per request. Doubao rotates its own cookies
 * server-side; the first rejected request is the accurate expiry signal.
 */
export const CREDENTIAL_TTL_MS = 10 * 60 * 1000

/**
 * Core cookie names Doubao actually requires to authenticate an account.
 *
 * `browserLogin()` still waits briefly for the full 9-cookie jar below so
 * anti-bot and expiry cookies (`sid_guard`, `ttwid`, `s_v_web_id`, ...) are
 * captured whenever issued, while `loadBrowserCredentials()` will not discard an
 * otherwise working session merely because an auxiliary tracking cookie was
 * blocked or delayed on a user's machine.
 */
export const CORE_AUTH_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'uid_tt',
] as const

/**
 * Full cookie set Doubao's web/client stack normally sets.
 * Verified in M1/M2: this exact set authenticated while the app was closed.
 */
export const REQUIRED_COOKIE_NAMES = [
  'sessionid',
  'sessionid_ss',
  'sid_tt',
  'sid_guard',
  'uid_tt',
  'ttwid',
  'odin_tt',
  'passport_csrf_token',
  's_v_web_id',
] as const

/* ------------------------------------------------------------------ *
 * Windows DPAPI
 * ------------------------------------------------------------------ */

interface DataBlob {
  cbData: number
  pbData: Buffer
}

/**
 * Absolute path to Windows PowerShell, or the bare name as a last resort.
 *
 * Resolving through PATH means a planted `powershell.exe` earlier in the search
 * order receives this call's input on stdin — which is a session cookie or the
 * DPAPI master key. The system copy lives at a fixed location, so ask for it.
 */
function powershellPath(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  const direct = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return existsSync(direct) ? direct : 'powershell.exe'
}

/**
 * The environment handed to the DPAPI helper.
 *
 * An explicit allow-list rather than a spread of the host environment: that
 * environment carries every API key this DSH install has, and none of them has
 * any business in a process whose only job is one crypt32 call.
 */
function dpapiChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of [
    'SystemRoot',
    'windir',
    'SystemDrive',
    'ComSpec',
    'PATH',
    'PATHEXT',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HOMEDRIVE',
    'HOMEPATH',
    'OS',
    'PROCESSOR_ARCHITECTURE',
  ]) {
    const value = process.env[name]
    if (value !== undefined) env[name] = value
  }
  if (env.SystemRoot === undefined && env.windir !== undefined) env.SystemRoot = env.windir
  return env
}

const DPAPI_OK_PREFIX = 'DSH_DPAPI_OK:'
const BASE64_OUTPUT = /^[A-Za-z0-9+/]+={0,2}$/

class DpapiBlobRejectedError extends Error {
  constructor() {
    super('Windows DPAPI rejected the blob (CryptUnprotectData returned false)')
  }
}

function parseDpapiStdout(result: { status: number | null; stdout: string | null; stderr: string | null; error?: Error }): Buffer {
  if (result.error !== undefined) {
    throw new Error(`Windows DPAPI helper failed to start: ${result.error.message}`)
  }
  const stdout = result.stdout ?? ''
  if (stdout.trim() === '') {
    const stderr = result.stderr ?? ''
    throw new Error(
      `Windows DPAPI helper produced no output (status=${result.status}, ` +
      `stdout=${JSON.stringify(stdout.slice(0, 120))}, ` +
      `stderr=${JSON.stringify(stderr.slice(-400))})`,
    )
  }
  for (const line of stdout.split(/\r?\n/).reverse()) {
    const candidate = line.trim()
    if (!candidate || candidate.startsWith('#') || candidate.startsWith('<')) continue
    if (candidate === 'DPAPI_CALL_FAILED') {
      throw new DpapiBlobRejectedError()
    }
    const payload = candidate.startsWith(DPAPI_OK_PREFIX)
      ? candidate.slice(DPAPI_OK_PREFIX.length)
      : candidate
    if (!BASE64_OUTPUT.test(payload) || payload.length % 4 !== 0) continue
    const decoded = Buffer.from(payload, 'base64')
    if (decoded.length > 0) return decoded
  }
  const stderr = result.stderr ?? ''
  throw new Error(
    `DPAPI helper returned no usable output (status=${result.status}, stderr=${JSON.stringify(stderr.slice(-300))})`,
  )
}

/**
 * Primary DPAPI path using the signed built-in .NET `System.Security` assembly
 * via `-EncodedCommand`: avoids `csc.exe` runtime compilation and temp `.ps1`
 * files, which antivirus / ConstrainedLanguage / AllSigned GPOs often block.
 */
function dpapiCallProtectedData(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  const op = mode === 'protect' ? 'Protect' : 'Unprotect'
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    'Add-Type -AssemblyName System.Security',
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    `  $out = [System.Security.Cryptography.ProtectedData]::${op}($bytes, $null, $scope)`,
    '} catch [System.Security.Cryptography.CryptographicException] {',
    "  [Console]::Out.Write('DPAPI_CALL_FAILED')",
    '  exit 3',
    '}',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($out))`,
  ].join('\r\n')
  const encoded = Buffer.from(ps, 'utf16le').toString('base64')
  const result = spawnSync(
    powershellPath(),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
    {
      encoding: 'utf8',
      maxBuffer: 1 << 24,
      windowsHide: true,
      input: blob.toString('base64'),
      env: dpapiChildEnv(),
    },
  )
  return parseDpapiStdout(result)
}

/**
 * Fallback DPAPI path calling `crypt32.dll` directly via P/Invoke in a temp script.
 * Used only if `System.Security.Cryptography.ProtectedData` could not be loaded.
 */
function dpapiCallNative(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  // The script is written to a temp .ps1 and run with `-File`, not passed via
  // -Command/-EncodedCommand: the C# P/Invoke source needs real newlines, and
  // any inline form flattens the here-string header into a parse error.
  const script = [
    // A param block must be the first statement in the file.
    'param([string]$Mode = "unprotect")',
    "$ErrorActionPreference = 'Stop'",
    '$ProgressPreference = "SilentlyContinue"',
    // The C# source is built with -TypeDefinition rather than -MemberDefinition.
    //
    // Two constraints drive that choice, both learned the hard way:
    //  * -MemberDefinition demands -Name, which then moves the struct into a
    //    nested namespace where PowerShell cannot resolve `[DshCrypt.DshDataBlob]`;
    //  * declaring the out-param as `ref IntPtr` is WRONG. The native
    //    DATA_BLOB is { DWORD cbData; pbData } = 16 bytes, but `ref IntPtr`
    //    only writes 8, so the pointer half stays zero and the following
    //    Marshal.Copy reads freed memory and faults the process.
    //    The struct below is the only correct shape.
    // PowerShell single-quoted string, C# double quotes — one level only.
    '$cs = \'using System; using System.Runtime.InteropServices; [StructLayout(LayoutKind.Sequential)] public struct DshDataBlob { public int cbData; public IntPtr pbData; } public static class DshCrypt { [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptUnprotectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); [DllImport("crypt32.dll", SetLastError = true)] public static extern bool CryptProtectData(ref DshDataBlob pDataIn, IntPtr szDataDescr, IntPtr pOptionalEntropy, IntPtr pvReserved, IntPtr pPromptStruct, int dwFlags, ref DshDataBlob pDataOut); }\'',
    'Add-Type -TypeDefinition $cs',
    // The payload arrives on STDIN, never in the environment: `env` of a child
    // process is visible to every other process of the same user (Task Manager,
    // WMI, a crashed-process dump), and this payload is a plaintext session —
    // the whole point of sealing it is that it does not travel in the clear.
    '$in = [Console]::In.ReadToEnd()',
    '$bytes = [System.Convert]::FromBase64String($in.Trim())',
    '$len = [int]$bytes.Length',
    '$mem = [Runtime.InteropServices.Marshal]::AllocHGlobal($len)',
    '[Runtime.InteropServices.Marshal]::Copy($bytes, 0, $mem, $len)',
    '$inBlob = New-Object DshDataBlob',
    '$inBlob.cbData = $len',
    '$inBlob.pbData = $mem',
    '$outBlob = New-Object DshDataBlob',
    // CRYPTPROTECT_UI_FORBIDDEN = 0x1. Protect and unprotect share every
    // argument shape except the entry point, so the mode is one branch.
    "if ($Mode -eq 'protect') {",
    '  $ok = [DshCrypt]::CryptProtectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '} else {',
    '  $ok = [DshCrypt]::CryptUnprotectData([ref]$inBlob, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$outBlob)',
    '}',
    "if (-not $ok) { [Console]::Out.Write('DPAPI_CALL_FAILED'); exit 3 }",
    '$res = New-Object byte[] $outBlob.cbData',
    '[Runtime.InteropServices.Marshal]::Copy($outBlob.pbData, $res, 0, $outBlob.cbData)',
    `[Console]::Out.Write('${DPAPI_OK_PREFIX}' + [System.Convert]::ToBase64String($res))`,
    '',
  ].join('\r\n')

  const scratch = mkdtempSync(join(tmpdir(), 'dsh-doubao-dpapi-'))
  const scriptPath = join(scratch, 'unprotect.ps1')
  try {
    // UTF8 without a BOM: a BOM in a -File script makes PowerShell choke on the
    // very first line, which surfaces as a bare non-zero exit with no stderr.
    writeFileSync(scriptPath, script, 'utf8')
    // spawnSync rather than execFileSync: PowerShell writes a CLIXML preamble to
    // stderr even on success, and execFileSync discards stdout when that happens.
    const result = spawnSync(
      powershellPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, mode],
      {
        encoding: 'utf8',
        maxBuffer: 1 << 24,
        windowsHide: true,
        // The payload rides on stdin (see the script above); the environment is
        // narrowed to what PowerShell needs to start.
        input: blob.toString('base64'),
        env: dpapiChildEnv(),
      },
    )
    return parseDpapiStdout(result)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/**
 * Call CryptProtectData / CryptUnprotectData via a short-lived PowerShell child.
 *
 * Node has no built-in DPAPI binding and the plugin must not pull in a native
 * addon, so we shell out to the Windows Data Protection API. The payload travels
 * over stdin and stdout and never touches disk.
 */
function dpapiCall(mode: 'protect' | 'unprotect', blob: Buffer): Buffer {
  try {
    return dpapiCallProtectedData(mode, blob)
  } catch (error: unknown) {
    if (error instanceof DpapiBlobRejectedError) throw error
    return dpapiCallNative(mode, blob)
  }
}

/* ------------------------------------------------------------------ *
 * The sealed browser sessions (multi-account store)
 * ------------------------------------------------------------------ */

/**
 * Where the account store lives.
 *
 * `doubao-accounts.json` is intentionally PLAINTEXT: it holds only opaque ids,
 * user-chosen labels and timestamps — never a cookie. Keeping it unsealed lets
 * the card list accounts without a DPAPI unprotect (a PowerShell child process)
 * and without ever touching a secret.
 *
 * `doubao-accounts.dpapi` holds `{ id: {header, pairs} }` for every account,
 * sealed with DPAPI in one blob. Adding/removing an account rewrites the blob.
 *
 * `doubao-credentials-browser.dpapi` is the pre-multi-account single session.
 * It is migrated on first read and removed; see {@link migrateLegacyStore}.
 */
const ACCOUNTS_META_FILENAME = 'doubao-accounts.json'
const ACCOUNTS_SEALED_FILENAME = 'doubao-accounts.dpapi'
const LEGACY_BROWSER_FILENAME = 'doubao-credentials-browser.dpapi'
/**
 * Non-secret session→account bindings. Keys are DSH session ids, values record
 * which account that conversation uses and whether the first turn has locked it.
 * Plaintext on purpose: no cookie, just ids and a boolean.
 */
const SESSION_ACCOUNTS_FILENAME = 'doubao-session-accounts.json'

/** Non-secret metadata the card needs to render the account list. */
export interface DoubaoAccountMeta {
  id: string
  label: string
  savedAt: number
}

interface AccountsMeta {
  version: 1
  accounts: DoubaoAccountMeta[]
  activeId: string | null
}

interface SealedSession {
  header: string
  pairs: [string, string][]
}

type SealedStore = Record<string, SealedSession>

function dshDir(): string {
  return join(homedir(), '.dsh')
}

function accountsMetaPath(): string {
  return join(dshDir(), ACCOUNTS_META_FILENAME)
}

function accountsSealedPath(): string {
  return join(dshDir(), ACCOUNTS_SEALED_FILENAME)
}

function sessionAccountsPath(): string {
  return join(dshDir(), SESSION_ACCOUNTS_FILENAME)
}

function legacyBrowserCachePath(): string {
  return join(dshDir(), LEGACY_BROWSER_FILENAME)
}

/**
 * Whether a pre-multi-account session file is still on disk.
 *
 * A successful migration deletes it, so any leftover means the legacy blob
 * could not be decrypted. When there are no accounts yet, that is an
 * "unreadable saved session" — NOT a first-run "not signed in" — and the card
 * must say so rather than sending the user through a pointless re-login that
 * would only hide the corrupt file.
 */
function legacyStorePresent(): boolean {
  try {
    return existsSync(legacyBrowserCachePath())
  } catch {
    return false
  }
}

/** Stable id for a newly added account. */
export function newAccountId(): string {
  return `a-${randomUUID()}`
}

/** Atomic write: temp file + rename, so a crash never leaves a half-written file. */
function atomicWrite(path: string, data: string | Buffer, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid.toString()}.tmp`
  try {
    writeFileSync(temp, data, mode === undefined ? {} : { mode })
    renameSync(temp, path)
  } catch (error: unknown) {
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
}

function defaultMeta(): AccountsMeta {
  return { version: 1, accounts: [], activeId: null }
}

/** Read the plaintext metadata, tolerating a missing or corrupt file. */
function readMeta(): AccountsMeta {
  try {
    const parsed = JSON.parse(readFileSync(accountsMetaPath(), 'utf8')) as Partial<AccountsMeta>
    if (parsed.version !== 1 || !Array.isArray(parsed.accounts)) return defaultMeta()
    const accounts: DoubaoAccountMeta[] = []
    const seen = new Set<string>()
    for (const entry of parsed.accounts as Partial<DoubaoAccountMeta>[]) {
      if (typeof entry?.id !== 'string' || entry.id === '' || seen.has(entry.id)) continue
      seen.add(entry.id)
      accounts.push({
        id: entry.id,
        label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : '豆包账号',
        savedAt: typeof entry.savedAt === 'number' && Number.isFinite(entry.savedAt) ? entry.savedAt : 0,
      })
    }
    const activeId = typeof parsed.activeId === 'string' && seen.has(parsed.activeId) ? parsed.activeId : null
    return { version: 1, accounts, activeId }
  } catch {
    return defaultMeta()
  }
}

function writeMeta(meta: AccountsMeta): void {
  atomicWrite(accountsMetaPath(), `${JSON.stringify(meta, null, 2)}\n`)
}

/** Read the sealed multi-account blob. Missing/corrupt → empty store. */
function readSealedStore(): SealedStore {
  try {
    const sealed = readFileSync(accountsSealedPath())
    const parsed = JSON.parse(dpapiCall('unprotect', sealed).toString('utf8')) as SealedStore
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

function writeSealedStore(store: SealedStore): void {
  const sealed = dpapiCall('protect', Buffer.from(JSON.stringify(store), 'utf8'))
  atomicWrite(accountsSealedPath(), sealed, 0o600)
}

/**
 * Convert the one old single-session file into the first account, once.
 *
 * Called on every read path. The old file is kept until the migration's writes
 * succeed, then removed; a failure leaves it intact so a later start retries.
 */
function migrateLegacyStore(): void {
  let legacy: Buffer
  try {
    legacy = readFileSync(legacyBrowserCachePath())
  } catch {
    return // nothing to migrate
  }
  let parsed: { savedAt?: unknown; header?: unknown; pairs?: unknown }
  try {
    parsed = JSON.parse(dpapiCall('unprotect', legacy).toString('utf8')) as typeof parsed
  } catch {
    return // a corrupt legacy blob cannot be rescued here
  }
  if (typeof parsed.header !== 'string' || !Array.isArray(parsed.pairs)) return
  const pairs: [string, string][] = []
  for (const entry of parsed.pairs) {
    if (Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string') {
      pairs.push([entry[0] as string, entry[1] as string])
    }
  }
  if (pairs.length === 0) return
  const meta = readMeta()
  if (meta.accounts.length > 0) {
    // A new store already exists: the legacy file is a stale leftover.
    try { unlinkSync(legacyBrowserCachePath()) } catch { /* already gone */ }
    return
  }
  const id = newAccountId()
  meta.accounts.push({ id, label: '豆包账号 1', savedAt: typeof parsed.savedAt === 'number' ? parsed.savedAt : Date.now() })
  meta.activeId = id
  const store = readSealedStore()
  store[id] = { header: parsed.header, pairs }
  writeSealedStore(store)
  writeMeta(meta)
  try { unlinkSync(legacyBrowserCachePath()) } catch { /* already gone */ }
}

/** The account metadata list, oldest first. Empty when nothing is signed in. */
export function listAccounts(): DoubaoAccountMeta[] {
  migrateLegacyStore()
  return readMeta().accounts.map(entry => ({ ...entry }))
}

/** The active account's id, or null when none is selected. */
export function activeAccountId(): string | null {
  migrateLegacyStore()
  return readMeta().activeId
}

/* ------------------------------------------------------------------ *
 * Session → account bindings
 *
 * A DSH conversation is bound to ONE Doubao account for its whole life: the
 * upstream thread lives under that account, so switching accounts mid-thread
 * would append to a conversation the new account does not own. The binding is
 * chosen when the conversation is FIRST created and locked after its first turn.
 * ------------------------------------------------------------------ */

export interface SessionAccountBinding {
  accountId: string
  /** True once the first turn has been sent; the account can no longer change. */
  locked: boolean
}

type SessionAccountMap = Record<string, SessionAccountBinding>

function readSessionAccounts(): SessionAccountMap {
  try {
    const parsed = JSON.parse(readFileSync(sessionAccountsPath(), 'utf8')) as Record<string, unknown>
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: SessionAccountMap = {}
    for (const [sid, value] of Object.entries(parsed)) {
      if (value === null || typeof value !== 'object') continue
      const entry = value as { accountId?: unknown; locked?: unknown }
      if (typeof entry.accountId !== 'string' || entry.accountId === '') continue
      out[sid] = { accountId: entry.accountId, locked: entry.locked === true }
    }
    return out
  } catch {
    return {}
  }
}

function writeSessionAccounts(map: SessionAccountMap): void {
  atomicWrite(sessionAccountsPath(), `${JSON.stringify(map, null, 2)}\n`)
}

/** The account bound to a DSH session, or undefined when it inherits the active account. */
export function sessionAccount(sessionId: string | undefined): SessionAccountBinding | undefined {
  if (sessionId === undefined || sessionId === '') return undefined
  const map = readSessionAccounts()
  const binding = map[sessionId]
  return binding === undefined ? undefined : { ...binding }
}

/** Resolve which account id serves a session: its binding, or the active account. */
export function accountIdForSession(sessionId: string | undefined): string | null {
  migrateLegacyStore()
  const binding = sessionAccount(sessionId)
  if (binding !== undefined && listAccounts().some(a => a.id === binding.accountId)) return binding.accountId
  return activeAccountId()
}

/**
 * Bind a DSH session to an account. Returns false — leaving the existing choice
 * intact — when the first turn has already been sent (`locked`), so the account
 * can only be chosen at conversation creation. A binding can be set again while
 * unlocked (the user changes their mind before sending anything).
 */
export function setSessionAccount(sessionId: string, accountId: string): boolean {
  migrateLegacyStore()
  if (sessionId === '' || !listAccounts().some(a => a.id === accountId)) return false
  const map = readSessionAccounts()
  const existing = map[sessionId]
  if (existing?.locked === true) return false
  map[sessionId] = { accountId, locked: false }
  writeSessionAccounts(map)
  return true
}

/** Lock a session's account after its first turn. Idempotent. */
export function lockSessionAccount(sessionId: string): void {
  const map = readSessionAccounts()
  const binding = map[sessionId]
  if (binding === undefined) return
  if (binding.locked) return
  map[sessionId] = { ...binding, locked: true }
  writeSessionAccounts(map)
}

/** Drop bindings for a removed account, so nothing points at a deleted id. */
function forgetAccountBindings(accountId: string): void {
  const map = readSessionAccounts()
  let changed = false
  for (const [sid, binding] of Object.entries(map)) {
    if (binding.accountId === accountId) {
      delete map[sid]
      changed = true
    }
  }
  if (changed) writeSessionAccounts(map)
}

/**
 * Choose which sealed account serves every upstream request.
 *
 * Returns false when the id is not in the store, so a stale account id cannot
 * make every request fall back to "not signed in" without an explanation.
 */
export function setActiveAccount(id: string): boolean {
  migrateLegacyStore()
  const meta = readMeta()
  if (!meta.accounts.some(account => account.id === id)) return false
  meta.activeId = id
  writeMeta(meta)
  invalidateCredentialCache()
  return true
}

/** Rename an account's display label. No-op for an unknown id. */
export function renameAccount(id: string, label: string): boolean {
  const trimmed = label.trim().slice(0, 80)
  if (trimmed === '') return false
  const meta = readMeta()
  const account = meta.accounts.find(entry => entry.id === id)
  if (account === undefined) return false
  account.label = trimmed
  writeMeta(meta)
  return true
}

/**
 * Remove an account. The active account can be removed — the next account in
 * the list becomes active automatically, so there is always a valid selection
 * while any account remains. Deleting the last account clears the store.
 */
export function removeAccount(id: string): boolean {
  migrateLegacyStore()
  const meta = readMeta()
  const before = meta.accounts.length
  meta.accounts = meta.accounts.filter(entry => entry.id !== id)
  if (meta.accounts.length === before) return false
  if (meta.activeId === id) meta.activeId = meta.accounts[0]?.id ?? null
  const store = readSealedStore()
  delete store[id]
  writeSealedStore(store)
  writeMeta(meta)
  forgetAccountBindings(id)
  invalidateCredentialCache()
  return true
}

/**
 * Seal a set of cookies as a NEW account and make it active.
 *
 * The label default is `豆包账号 N`, where N keeps incrementing so removing an
 * account never produces a duplicate label. Returns the new account's metadata.
 */
export function addBrowserAccount(pairs: Map<string, string>, label?: string): DoubaoAccountMeta {
  migrateLegacyStore()
  const id = newAccountId()
  const header = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  const session: SealedSession = { header, pairs: [...pairs.entries()] }
  const store = readSealedStore()
  store[id] = session
  writeSealedStore(store)
  const meta = readMeta()
  const nextLabel = label?.trim() || `豆包账号 ${meta.accounts.length + 1}`
  const account: DoubaoAccountMeta = { id, label: nextLabel, savedAt: Date.now() }
  meta.accounts.push(account)
  meta.activeId = id
  writeMeta(meta)
  invalidateCredentialCache()
  return account
}

/**
 * Replace the ACTIVE account's cookies in place (a re-login of the same account).
 *
 * Keeps the account id, label and its position in the list; existing selections
 * in other accounts are untouched. With no account yet, this creates the first
 * one via {@link addBrowserAccount}.
 */
export function saveBrowserCredentials(pairs: Map<string, string>): void {
  migrateLegacyStore()
  const meta = readMeta()
  if (meta.activeId === null) {
    addBrowserAccount(pairs)
    return
  }
  const id = meta.activeId
  const header = [...pairs.entries()].map(([name, value]) => `${name}=${value}`).join('; ')
  const store = readSealedStore()
  store[id] = { header, pairs: [...pairs.entries()] }
  writeSealedStore(store)
  const account = meta.accounts.find(entry => entry.id === id)
  if (account !== undefined) account.savedAt = Date.now()
  writeMeta(meta)
  invalidateCredentialCache()
}

type CredRead =
  | { ok: true; credentials: DoubaoCredentials }
  | { ok: false; kind: 'missing' | 'dpapi' | 'incomplete'; reason: string }

/**
 * Read one account's sealed session by id (no migration / active-account logic).
 *
 * Shared by the active-account path and the per-session path so both apply the
 * same core-cookie validation: a half session is never served upstream.
 */
function readCredentialsById(id: string): CredRead {
  const store = readSealedStore()
  const session = store[id]
  if (session === undefined || typeof session.header !== 'string' || !Array.isArray(session.pairs)) {
    return {
      ok: false,
      kind: 'dpapi',
      reason: '本机保存的会话格式损坏（无法解密），请重新登录一次。',
    }
  }
  const pairs = new Map<string, string>()
  for (const entry of session.pairs) {
    if (!Array.isArray(entry) || entry.length !== 2) continue
    const [name, value] = entry as [unknown, unknown]
    if (typeof name === 'string' && typeof value === 'string' && name !== '') pairs.set(name, value)
  }
  const missingCore = CORE_AUTH_COOKIE_NAMES.filter((name) => !pairs.get(name))
  // A session that decrypts but lacks a core auth cookie is a HALF session: the
  // scan was abandoned mid-flow or the server rotated part of the jar. Serving
  // it would fail upstream with a message about the account, not about the
  // login, so treat it as absent and let the card ask for a fresh scan.
  if (missingCore.length > 0) {
    return {
      ok: false,
      kind: 'incomplete',
      reason: `登录态不完整（缺少 ${missingCore.join(', ')}），请在豆包卡片里点「重新登录」重新扫码。`,
    }
  }
  return { ok: true, credentials: { ok: true, header: session.header, pairs, accountId: id } }
}

/** Read the ACTIVE sealed session along with a failure diagnosis when unusable. */
function readBrowserCredentials(): CredRead {
  migrateLegacyStore()
  const meta = readMeta()
  if (meta.activeId === null || !meta.accounts.some(account => account.id === meta.activeId)) {
    // A legacy session file that could not be migrated is a saved-but-unreadable
    // session, not a first-run sign-out. Keep the honest DPAPI failure text.
    if (legacyStorePresent()) {
      return {
        ok: false,
        kind: 'dpapi',
        reason: '本机保存的会话无法解密（旧版登录态无法读取），请重新登录一次。',
      }
    }
    return {
      ok: false,
      kind: 'missing',
      reason: '还没有浏览器登录态。请在豆包卡片里点「添加账号」扫码一次。',
    }
  }
  return readCredentialsById(meta.activeId)
}

/** Read the active sealed session, or `undefined` when absent/unusable. */
export function loadBrowserCredentials(): DoubaoCredentials | undefined {
  const result = readBrowserCredentials()
  return result.ok ? result.credentials : undefined
}

/** True when an active sealed session exists on disk. */
export function hasBrowserCredentials(): boolean {
  return loadBrowserCredentials() !== undefined
}

/** Clear ALL accounts (the old "drop the sealed session" behavior, widened). */
export function clearBrowserCredentials(): void {
  try { unlinkSync(accountsMetaPath()) } catch { /* already gone */ }
  try { unlinkSync(accountsSealedPath()) } catch { /* already gone */ }
  try { unlinkSync(sessionAccountsPath()) } catch { /* already gone */ }
  try { unlinkSync(legacyBrowserCachePath()) } catch { /* already gone */ }
}

/* ------------------------------------------------------------------ *
 * Profile location
 * ------------------------------------------------------------------ */

/**
 * Locate the Doubao Chromium profile directory on this machine.
 *
 * Discovery lives in `./doubao-profile.ts` and is re-exported here because
 * every caller (discovery, upstream, doctor, probe) reaches for it through this
 * module. It is no longer hardcoded to `%LOCALAPPDATA%`: the app lets users put
 * `User Data` on another drive, and a fixed path made those installs look "not
 * installed". The cookie jar inside that folder is no longer read — the paths
 * still matter for the task-mode workspace and for diagnostics.
 */
export {
  findDoubaoUserDataDir,
  listDoubaoProfiles,
  describeProfileLocation,
  extractUserDataDir,
  resolveUserProvided,
  setProfileOverride,
  looksLikeProfile,
  PROFILE_ENV,
  type DoubaoProfileLocation,
  type ProfileSource,
} from './doubao-profile.ts'

/* ------------------------------------------------------------------ *
 * Public entry point
 * ------------------------------------------------------------------ */

const DPAPI_FAILURE_CACHE_TTL_MS = 15_000
/**
 * Credential cache is per account id: a session bound to account B must never
 * be served account A's cached cookies, and changing the active account or a
 * binding cannot silently reuse another account's entry.
 */
const credentialCache = new Map<string, { at: number; credentials: DoubaoCredentials; ttlMs: number }>()
/** Cache key for the active-account path when no account id is available. */
const ACTIVE_CACHE_KEY = '@active'

function cacheGet(key: string, force: boolean): DoubaoCredentials | undefined {
  if (force) return undefined
  const entry = credentialCache.get(key)
  if (entry === undefined) return undefined
  return Date.now() - entry.at < entry.ttlMs ? entry.credentials : undefined
}

function cachePut(key: string, read: CredRead, credentials: DoubaoCredentials): void {
  if (read.ok) {
    credentialCache.set(key, { at: Date.now(), credentials, ttlMs: CREDENTIAL_TTL_MS })
  } else if (read.kind === 'dpapi') {
    credentialCache.set(key, { at: Date.now(), credentials, ttlMs: DPAPI_FAILURE_CACHE_TTL_MS })
  } else {
    credentialCache.delete(key)
  }
}

function credentialsFromRead(read: CredRead): DoubaoCredentials {
  return read.ok
    ? read.credentials
    : { ok: false, reason: read.reason, header: '', pairs: new Map() }
}

/**
 * The session this plugin runs on: the sealed browser sign-in, or a failure that
 * tells the user what to do about it.
 *
 * Cached in process memory for `CREDENTIAL_TTL_MS` because the read costs a
 * PowerShell child process. A failure is reported as `{ ok: false, reason }`
 * rather than thrown so the provider can surface an actionable message instead
 * of a stack trace; the login route drops this cache, so a fresh scan is visible
 * immediately. Missing-file (`ENOENT`) reads are cheap and never cached, so a
 * CLI sign-in is picked up immediately without a restart.
 */
export function loadDoubaoCredentials(options: { force?: boolean } = {}): DoubaoCredentials {
  const cached = cacheGet(ACTIVE_CACHE_KEY, options.force === true)
  if (cached !== undefined) return cached
  const read = readBrowserCredentials()
  const credentials = credentialsFromRead(read)
  cachePut(ACTIVE_CACHE_KEY, read, credentials)
  return credentials
}

/**
 * Credentials for a SPECIFIC account id, independent of the active account.
 * Used by per-session bindings so two conversations can run on two accounts.
 */
export function loadCredentialsForAccount(accountId: string, options: { force?: boolean } = {}): DoubaoCredentials {
  const cached = cacheGet(accountId, options.force === true)
  if (cached !== undefined) return { ...cached, accountId }
  const read = readCredentialsById(accountId)
  const credentials = credentialsFromRead(read)
  cachePut(accountId, read, credentials)
  return { ...credentials, accountId }
}

/**
 * Re-load the exact account a set of credentials came from. Break/revoke paths
 * run after the chat request boundary (cancel, socket close, orphan timer) and
 * no longer have the DSH session id, but they must interrupt the server under
 * the SAME account that started the turn.
 */
export function reloadCredentialsFor(credentials: DoubaoCredentials): DoubaoCredentials {
  // No account id means these are injected/legacy credentials with no store
  // entry to reload: keep them verbatim (tests and custom resolvers rely on it).
  if (credentials.accountId === undefined) return credentials
  return loadCredentialsForAccount(credentials.accountId)
}

/**
 * Credentials for a DSH session: its bound account when one is set, otherwise
 * the active account. Missing/invalid bindings fall back to the active account
 * rather than failing the turn.
 */
export function loadCredentialsForSession(sessionId: string | undefined): DoubaoCredentials {
  const accountId = accountIdForSession(sessionId)
  if (accountId === null) return loadDoubaoCredentials()
  return loadCredentialsForAccount(accountId)
}

/** Drop the in-memory credential cache. Used by tests and by explicit user refresh. */
export function invalidateCredentialCache(): void {
  credentialCache.clear()
}

/**
 * Revoke ALL sealed sessions on disk as well.
 *
 * Called when the server refuses the active session in a way that cannot be
 * attributed to one account (the shim's revoke path). Replacing it needs a fresh
 * QR scan, so keeping the file would only make every later request fail the same
 * way while the card still showed a signed-in account. Card-level account
 * deletion uses {@link removeAccount} instead, which keeps the other accounts.
 */
export function clearCredentialCache(): void {
  credentialCache.clear()
  clearBrowserCredentials()
}
