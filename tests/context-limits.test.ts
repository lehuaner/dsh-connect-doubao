/**
 * Per-model context-window overrides.
 *
 * Both the `contextWindow` advertised to the picker and the 工作任务
 * `input_token_limit` were hardcoded (128k / 256k). These tests pin the new
 * settings path end to end: parsing → persisting → applying, plus the
 * conservative fallbacks that must keep the old behaviour when nothing is set.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setContextLimitOverrides, contextLimitFor, taskInputLimitFor } from '../src/doubao-catalog.ts'
import { contextLimitsOf, CONTEXT_LIMITS_FIELD } from '../src/doubao-config.ts'
import { readStoredSettings, withStoredSettings, writeStoredSetting } from '../src/doubao-store.ts'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'doubao-limits-'))
  file = join(dir, 'settings.json')
  // Reset the module-level override between tests.
  setContextLimitOverrides({})
})

afterEach(() => {
  setContextLimitOverrides({})
  rmSync(dir, { recursive: true, force: true })
})

describe('contextLimitsOf', () => {
  it('parses a plain model-id → tokens map', () => {
    expect(contextLimitsOf({ contextLimits: { '5': 256000, 'seed-lite-7b': 128000 } }))
      .toEqual({ '5': 256000, 'seed-lite-7b': 128000 })
  })

  it('drops non-positive, non-finite and non-numeric values', () => {
    expect(contextLimitsOf({ contextLimits: { 'a': 0, 'b': -5, 'c': NaN, 'd': 'x', 'e': 256000 } }))
      .toEqual({ 'e': 256000 })
  })

  it('rounds fractional token counts', () => {
    expect(contextLimitsOf({ contextLimits: { '5': 256123.4 } })).toEqual({ '5': 256123 })
    expect(contextLimitsOf({ contextLimits: { '5': 256123.6 } })).toEqual({ '5': 256124 })
  })

  it('returns {} when the field is absent, null or malformed', () => {
    expect(contextLimitsOf({})).toEqual({})
    expect(contextLimitsOf({ contextLimits: null })).toEqual({})
    expect(contextLimitsOf({ contextLimits: ['5'] })).toEqual({})
  })
})

describe('contextLimitFor / taskInputLimitFor', () => {
  it('falls back to the default when no override is set', () => {
    expect(contextLimitFor('5')).toBe(128_000)
    // The captured client's literal task budget is preserved with no override.
    expect(taskInputLimitFor('5')).toBe('256k')
  })

  it('applies an override to both consumers', () => {
    setContextLimitOverrides({ '5': 512_000 })
    expect(contextLimitFor('5')).toBe(512_000)
    expect(taskInputLimitFor('5')).toBe('512k')
  })

  it('formats the task limit in whole k', () => {
    setContextLimitOverrides({ 'x': 131_072 })
    expect(taskInputLimitFor('x')).toBe('131k')
  })

  it('ignores values below the 1000-token floor', () => {
    setContextLimitOverrides({ 'tiny': 500, 'ok': 1000 })
    expect(contextLimitFor('tiny')).toBe(128_000)
    expect(contextLimitFor('ok')).toBe(1000)
    expect(taskInputLimitFor('tiny')).toBe('256k')
    expect(taskInputLimitFor('ok')).toBe('1k')
  })

  it('leaves unrelated models untouched', () => {
    setContextLimitOverrides({ '5': 512_000 })
    expect(contextLimitFor('other')).toBe(128_000)
    expect(taskInputLimitFor('other')).toBe('256k')
  })
})

describe('settings persistence', () => {
  it('writes and reads contextLimits through the plugin settings file', () => {
    writeStoredSetting(CONTEXT_LIMITS_FIELD, { '5': 256000 }, file)
    expect(readStoredSettings(file).contextLimits).toEqual({ '5': 256000 })
  })

  it('filters invalid entries at write time', () => {
    writeStoredSetting(CONTEXT_LIMITS_FIELD, { 'a': 256000, 'b': 'nope', 'c': -1 }, file)
    expect(readStoredSettings(file).contextLimits).toEqual({ 'a': 256000 })
  })

  it('carries stored limits over the Loader config, and the config over an empty file', () => {
    const fromFile = withStoredSettings({ enabledModelIds: ['5'], toolEmulation: true }, file)
    expect(fromFile.contextLimits).toEqual({})

    writeStoredSetting(CONTEXT_LIMITS_FIELD, { '5': 512000 }, file)
    const withOverride = withStoredSettings({ enabledModelIds: ['5'], toolEmulation: true }, file)
    expect(withOverride.contextLimits).toEqual({ '5': 512000 })
  })

  it('keeps a corrupt file from breaking the provider config', () => {
    writeFileSync(file, '{corrupt', 'utf8')
    expect(readStoredSettings(file).contextLimits).toBeUndefined()
    expect(withStoredSettings({ enabledModelIds: [], toolEmulation: true }, file).contextLimits).toEqual({})
  })
})
