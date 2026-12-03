/**
 * The plugin's OWN settings file.
 *
 * Why this exists instead of the host settings service.
 *
 * The Loader hands `apply` a config object and the host can write it back with
 * `settings.mutate`, but on DSH 0.2.1 that whole path is closed to THIS plugin
 * for a reason we could not fix from the outside: the plugin's fiber never
 * reaches ACTIVE (it sits at state 1 = LOADING, next to `hmr`, `credentials` and
 * `skill-mcp-manager`), so `entry.fiber.runtime.Config` is never populated.
 * `ConfigEditor.entries()` keeps the row, `describe()` filters it out, and
 * `mutate()` fails with
 *
 *   No configurable plugin entry "dsh-connect-doubao"
 *
 * which the card surfaced as `保存失败：namespace … missing from describe()`.
 * The observable consequence is that EVERY settings write for this plugin has
 * always been dropped — including the ones a user made by hand — so the switch
 * could never persist, whatever the schema said.
 *
 * Rather than fight a lifecycle we do not control, the two switches live in a
 * file this plugin owns. That is strictly more reliable than the host path:
 * the write is synchronous, atomic (write-temp-then-rename), and the read does
 * not depend on any host service being up.
 *
 * Precedence: the file WINS over the config the Loader passes in, because the
 * file is the only place a write can land. A host config that disagrees is
 * ignored on purpose — trusting it would resurrect the silent-revert bug.
 *
 * @module dsh-connect-doubao/store
 */
import { readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  CATALOG_AT_SAVE_FIELD,
  CONTEXT_LIMITS_FIELD,
  ENABLED_MODEL_IDS_FIELD,
  PROFILE_DIR_FIELD,
  TOOL_EMULATION_FIELD,
  catalogAtSaveOf,
  contextLimitsOf,
  enabledIdsOf,
  profileDirOf,
  titlePrefixOf,
  TITLE_PREFIX_ENABLED_FIELD,
  TITLE_PREFIX_FIELD,
  type DoubaoSettings,
} from './doubao-config.ts'

/** Absolute path of the settings file. Mirrors where the credential cache lives. */
export function settingsFilePath(): string {
  return join(homedir(), '.dsh', 'dsh-connect-doubao.settings.json')
}

/** The subset of a config blob this plugin can persist. */
function normalise(raw: unknown): Partial<DoubaoSettings> {
  const out: Partial<DoubaoSettings> = {}
  const ids = enabledIdsOf(raw)
  if (ids !== undefined) out.enabledModelIds = ids
  const snapshot = catalogAtSaveOf(raw)
  if (snapshot !== undefined) out.catalogAtSave = snapshot
  const tools = (raw as { toolEmulation?: unknown } | undefined)?.toolEmulation
  if (typeof tools === 'boolean') out.toolEmulation = tools
  const profile = (raw as { profileDir?: unknown } | undefined)?.profileDir
  if (typeof profile === 'string') out.profileDir = profile
  const limits = contextLimitsOf(raw)
  if (Object.keys(limits).length > 0) out.contextLimits = limits
  const prefixCfg = titlePrefixOf(raw)
  if (prefixCfg.enabled) out.titlePrefixEnabled = true
  if (prefixCfg.prefix !== '') out.titlePrefix = prefixCfg.prefix
  return out
}

/**
 * Read the persisted settings, or `{}` when the file is missing or unusable.
 *
 * Never throws: a corrupt file must not stop the provider from registering, and
 * the caller treats "no file" and "bad file" identically — fall back to what
 * the Loader supplied.
 */
export function readStoredSettings(path: string = settingsFilePath()): Partial<DoubaoSettings> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch {
    return {}
  }
  try {
    return normalise(JSON.parse(text) as unknown)
  } catch {
    return {}
  }
}

/**
 * Merge persisted settings over the Loader-supplied config.
 *
 * Only recognised keys are carried, so a hand-edited file cannot inject an
 * unknown field into the live config object.
 */
export function withStoredSettings(config: unknown, path: string = settingsFilePath()): DoubaoSettings {
  const base: DoubaoSettings = {
    enabledModelIds: enabledIdsOf(config) ?? [],
    catalogAtSave: catalogAtSaveOf(config),
    toolEmulation: (config as { toolEmulation?: unknown } | undefined)?.toolEmulation !== false,
    profileDir: profileDirOf(config) ?? '',
    contextLimits: contextLimitsOf(config),
  }
  const stored = readStoredSettings(path)
  return {
    enabledModelIds: stored.enabledModelIds ?? base.enabledModelIds,
    catalogAtSave: stored.catalogAtSave ?? base.catalogAtSave,
    toolEmulation: stored.toolEmulation ?? base.toolEmulation,
    profileDir: stored.profileDir ?? base.profileDir,
    contextLimits: Object.keys(stored.contextLimits ?? {}).length > 0
      ? stored.contextLimits!
      : base.contextLimits,
    titlePrefixEnabled: stored.titlePrefixEnabled ?? titlePrefixOf(config).enabled,
    titlePrefix: stored.titlePrefix ?? titlePrefixOf(config).prefix,
  } as DoubaoSettings
}

/**
 * Persist one field, atomically.
 *
 * Write-temp-then-rename rather than a direct write: a crash mid-write would
 * otherwise leave a truncated JSON file, and `readStoredSettings` would then
 * silently fall back to the Loader config — the exact "my setting vanished"
 * symptom this module exists to remove.
 */
export function writeStoredSetting(
  field: string,
  value: unknown,
  path: string = settingsFilePath(),
): void {
  if (
    field !== ENABLED_MODEL_IDS_FIELD
    && field !== TOOL_EMULATION_FIELD
    && field !== PROFILE_DIR_FIELD
    && field !== CONTEXT_LIMITS_FIELD
    && field !== TITLE_PREFIX_ENABLED_FIELD
    && field !== TITLE_PREFIX_FIELD
  ) {
    throw new Error(`field ${field} is not persistable`)
  }
  const next = { ...readStoredSettings(path) }
  if (field === ENABLED_MODEL_IDS_FIELD) {
    if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) {
      throw new Error(`invalid value for ${field}`)
    }
    next.enabledModelIds = value.filter((entry): entry is string => typeof entry === 'string')
  } else if (field === TOOL_EMULATION_FIELD) {
    if (typeof value !== 'boolean') throw new Error(`invalid value for ${field}`)
    next.toolEmulation = value
  } else if (field === CONTEXT_LIMITS_FIELD) {
    const limits = contextLimitsOf({ [field]: value })
    next.contextLimits = limits
  } else if (field === TITLE_PREFIX_ENABLED_FIELD) {
    if (typeof value !== 'boolean') throw new Error(`invalid value for ${field}`)
    next.titlePrefixEnabled = value
  } else if (field === TITLE_PREFIX_FIELD) {
    if (typeof value !== 'string') throw new Error(`invalid value for ${field}`)
    next.titlePrefix = value
  } else {
    if (typeof value !== 'string') throw new Error(`invalid value for ${field}`)
    next.profileDir = value
  }
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid.toString()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
  } catch (error: unknown) {
    // A leftover temp file would accumulate on every failed save.
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
}

/**
 * Persist the ticked ids TOGETHER with a save-time catalog snapshot, atomically.
 *
 * The snapshot is what makes the checklist meaningful now that its ids come
 * from live discovery: the picker filter keeps `ticked ∪ (catalog − snapshot)`,
 * so a model the user saw and left unticked disappears, while a model Doubao
 * ships after the save still shows up without a re-save. Writing both fields in
 * ONE store write keeps them consistent — a crash between two writes could
 * otherwise pair a fresh tick list with a stale snapshot.
 *
 * An empty `catalogIds` (discovery unavailable at save time) stores no snapshot,
 * which makes the filter strict — the pre-snapshot behaviour — rather than
 * whitelisting nothing and re-publishing everything.
 */
export function saveEnabledModelSelection(
  ids: readonly string[],
  catalogIds: readonly string[],
  path: string = settingsFilePath(),
): void {
  const ticked = [...ids].filter((entry): entry is string => typeof entry === 'string')
  const snapshot = [...catalogIds].filter((entry): entry is string => typeof entry === 'string')
  const next = { ...readStoredSettings(path) }
  next.enabledModelIds = ticked
  if (snapshot.length > 0) next.catalogAtSave = snapshot
  else delete next.catalogAtSave
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid.toString()}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
  } catch (error: unknown) {
    try { unlinkSync(temp) } catch { /* already gone */ }
    throw error
  }
}
