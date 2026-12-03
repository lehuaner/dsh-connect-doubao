/**
 * The DESKTOP CLIENT's own identity, read from the installed app.
 *
 * WHY THIS FILE EXISTS. `CLIENT_PARAMS` in `doubao-upstream.ts` used to carry a
 * frozen, hand-copied `device_id` / `tea_uuid` / `web_id` / `fp` triple. Those
 * values belong to whichever machine the constants were first captured on, NOT
 * to this one. The risk-control layer compares the request's self-declared
 * device against the device that actually owns the session, so a mismatch is
 * exactly what produced `710022004`, and — far more visibly — what made
 * 「工作任务 · 本地电脑」 refuse to dispatch at all: the server could not find the
 * machine the request claimed to be on, and answered
 * 「请前往 <device_name> 电脑上继续对话」.
 *
 * WHERE THE REAL VALUES LIVE. `%LOCALAPPDATA%\Doubao\User Data\Local State`
 * carries them in plain JSON under `aha.device`:
 *
 *   {"device_id":"1722282465577163","install_id":"3326444375123593",
 *    "mac_address":"84:7B:57:91:92:5E","pc_uuid":"B7FCD43F-…"}
 *
 * `Remote_State` repeats `device_id`, and `Default\Preferences` carries a
 * per-device runtime-environment key of the shape
 * `runtime-environment:local-device-name:<uid>:<aid>:<device_id>`, which is the
 * `device_name` the task runtime is registered under.
 *
 * WHAT THIS MODULE DOES NOT DO. It never writes to the client's files, never
 * reads cookies (those stay in the sealed store), and never invents a value: a
 * field it cannot prove is left `undefined`, and the caller falls back to the
 * frozen constant exactly as before. That keeps a machine WITHOUT the desktop
 * app behaving precisely as it did — only a machine that really has the client
 * gets to present the client's own identity, which is the whole point.
 *
 * @module dsh-connect-doubao/client-identity
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { findDoubaoUserDataDir } from './doubao-profile.ts'

/** Identity fields the desktop app declares about itself. */
export interface DoubaoClientIdentity {
  /** `aha.device.device_id` — the id the server knows this install by. */
  deviceId?: string
  /** `aha.device.install_id` — survives a device_id rotation. */
  installId?: string
  /** `aha.device.pc_uuid` — hardware-ish, stable per machine. */
  pcUuid?: string
  /** `device_name` the task runtime registers under (usually the hostname). */
  deviceName?: string
  /** Web-side install id (`web_id`), when the app exposes it. */
  webId?: string
  /** Client app version string (`2.36.8`), from `samantha_update_info`. */
  appVersion?: string
  /** Where the values were read from, for `doctor` output. Never a secret. */
  source?: string
}

/** Read a small text file, tolerating a running client holding it open. */
function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Pull the first `"key":"value"` pair out of a JSON-ish blob.
 *
 * Deliberately regex-based rather than `JSON.parse`: `Preferences` is a single
 * multi-megabyte line and `samantha_update_info` is not strict JSON at all. A
 * parse failure there would throw away a perfectly readable value.
 */
function field(text: string, key: string): string | undefined {
  const quoted = new RegExp(`"${key}"\\s*:\\s*"([^"]{1,128})"`).exec(text)
  if (quoted?.[1] !== undefined && quoted[1] !== '') return quoted[1]
  return undefined
}

/**
 * `device_name` the task runtime is registered under.
 *
 * `Preferences` stores the registration as a value, keyed by the runtime's own
 * composite id:
 *
 *   "runtime-environment:local-device-name:v1:<uid>:<aid>:<device_id>":
 *     {"appId":582478,"deviceId":"1722282465577163","deviceName":"LEHUAN-PC",…}
 *
 * The NAME is inside that object, not in the key — an earlier revision looked
 * for it in the key and therefore always came back empty. Returns `undefined`
 * when no such registration exists, which is the honest answer for an app that
 * has never opened 工作任务 on this machine.
 */
function deviceNameFromPreferences(text: string): string | undefined {
  // The registration object is stored inside an ESCAPED JSON string in real
  // profiles, so its quotes arrive as \"deviceName\":\"LEHUAN-PC\". Accepting an
  // optional backslash before each quote is what makes the same expression work
  // on both the escaped and the plain form.
  const match = /\\?"deviceName\\?"\s*:\s*\\?"([^"\\]{1,64})\\?"/.exec(text)
  const name = match?.[1]?.trim()
  if (name === undefined || name === '') return undefined
  return name
}

/**
 * Resolve the installed client's identity, or `undefined` when the app is not
 * present on this machine.
 *
 * The result is cached per process: the client writes these on install and on
 * login, never mid-turn, and `Local State` can be megabytes.
 */
let cached: DoubaoClientIdentity | null | undefined

export function readClientIdentity(): DoubaoClientIdentity | undefined {
  if (cached !== undefined) return cached ?? undefined
  const dir = findDoubaoUserDataDir()
  if (dir === undefined) {
    cached = null
    return undefined
  }
  const localState = readText(join(dir, 'Local State'))
  if (localState === undefined) {
    cached = null
    return undefined
  }
  const identity: DoubaoClientIdentity = { source: dir }
  const deviceId = field(localState, 'device_id')
  if (deviceId !== undefined) identity.deviceId = deviceId
  const installId = field(localState, 'install_id')
  if (installId !== undefined) identity.installId = installId
  const pcUuid = field(localState, 'pc_uuid')
  if (pcUuid !== undefined) identity.pcUuid = pcUuid

  const remoteState = readText(join(dir, 'Remote_State'))
  if (identity.deviceId === undefined && remoteState !== undefined) {
    const fromRemote = field(remoteState, 'device_id')
    if (fromRemote !== undefined) identity.deviceId = fromRemote
  }

  const preferences = readText(join(dir, 'Default', 'Preferences'))
  if (preferences !== undefined) {
    const name = deviceNameFromPreferences(preferences)
    if (name !== undefined) identity.deviceName = name
    // The web-side install id the app also presents. Distinct from `device_id`
    // on some installs, so it is read rather than derived.
    const webId = field(preferences, 'web_id')
    if (webId !== undefined) identity.webId = webId
  }

  // NOTE the file name: the app writes `saman_update_info` (no `th`), which is
  // NOT the `samantha` spelling used by the query parameter `samantha_web`.
  // Reading the wrong name silently produced no version at all.
  const updateInfo = readText(join(dir, 'saman_update_info'))
  if (updateInfo !== undefined) {
    // The updater records the version it is enforcing, which is the installed
    // build's version in practice (`vulcan_force_update_version: "2.36.8"`).
    // Tried first, then the plain keys some builds use instead.
    const version = /"vulcan_force_update_version"\s*:\s*"(\d+\.\d+\.\d+)"/.exec(updateInfo)?.[1]
      ?? /"(?:last_version|current_version|version)"\s*[:=]\s*"?(\d+\.\d+\.\d+)/.exec(updateInfo)?.[1]
    if (version !== undefined) identity.appVersion = version
  }

  cached = identity.deviceId === undefined && identity.deviceName === undefined ? null : identity
  return cached ?? undefined
}

/** Drop the cache — used by tests and after a client upgrade. */
export function invalidateClientIdentity(): void {
  cached = undefined
}

/** Reset hook for tests that need a clean slate. */
export function __resetClientIdentityCache(): void {
  cached = undefined
}