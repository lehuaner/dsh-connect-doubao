/**
 * Regression tests for the model-picker filter.
 *
 * The user report that started this: "豆包插件我只勾选了一个模型，但下拉菜单里
 * 显示了好多模型" (2026-12-02). The filter used to whitelist every id not in
 * the STATIC catalog, which made sense when the checklist listed the static six
 * entries — but discovery now supplies the checklist ids, so every discovered
 * entry rode the whitelist and ticking one could never remove the others.
 *
 * The fix bounds the whitelist with a save-time catalog snapshot
 * (`catalogAtSave`): the picker keeps `ticked ∪ (catalog − snapshot)`. These
 * tests pin both halves — the checklist finally wins, and a model Doubao ships
 * after the save still appears without a re-save.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DOUBAO_MODELS, enabledModelsOf, type DoubaoModelInfo } from '../src/doubao-catalog.ts'
import { catalogAtSaveOf, effectiveIds } from '../src/doubao-config.ts'
import { readStoredSettings, saveEnabledModelSelection, withStoredSettings } from '../src/doubao-store.ts'

/** A discovered id of exactly the shape the user's settings file holds. */
const TICKED = 'person-deepseek-v4-1-flash-261017'
/** Another discovered id, left unticked — the one that used to leak through. */
const UNTICKED_DISCOVERED = 'doubao-2-5-thinking-260915'
/** A purely synthetic id, to stand for a model shipped AFTER the save. */
const NEW_AFTER_SAVE = 'doubao-3-0-pro-261201'

/** The live picker catalog: discovered ids plus the static fallbacks. */
function discoveredCatalog(): DoubaoModelInfo[] {
  return [
    { id: TICKED, name: 'DeepSeek V4.1 Flash', reasoning: true, contextWindow: 300_000 },
    { id: UNTICKED_DISCOVERED, name: '豆包 2.5 Thinking', reasoning: true },
    { id: NEW_AFTER_SAVE, name: '豆包 3.0 Pro', reasoning: true },
    ...DOUBAO_MODELS,
  ]
}

const idsOf = (models: readonly DoubaoModelInfo[]): string[] => models.map((model) => model.id)

/**
 * What the picker offered at save time: the whole live catalog EXCEPT a model
 * shipped afterwards. A real snapshot covers everything the user could see,
 * static fallbacks included — otherwise the filter would read a static entry
 * as "new since the save" and keep it.
 */
const savedCatalogIds = (): string[] =>
  idsOf(discoveredCatalog()).filter((id) => id !== NEW_AFTER_SAVE)

describe('enabledModelsOf — never configured', () => {
  it('serves the whole catalog when the tick list is absent, snapshot or not', () => {
    const catalog = discoveredCatalog()
    expect(idsOf(enabledModelsOf(undefined, catalog))).toEqual(idsOf(catalog))
    expect(idsOf(enabledModelsOf(undefined, catalog, [TICKED]))).toEqual(idsOf(catalog))
  })

  it('serves the whole catalog for the schemastery default [] (not yet configured)', () => {
    const catalog = discoveredCatalog()
    expect(idsOf(enabledModelsOf([], catalog, [TICKED]))).toEqual(idsOf(catalog))
    // `effectiveIds` is what the callers actually pass, and it normalises the
    // same way — an empty saved list must not read as "ticked nothing".
    expect(effectiveIds({ enabledModelIds: [] })).toBeUndefined()
  })
})

describe('enabledModelsOf — the checklist wins', () => {
  it('keeps ONLY the ticked id when no snapshot exists (a pre-snapshot save)', () => {
    const picked = enabledModelsOf([TICKED], discoveredCatalog())
    expect(idsOf(picked)).toEqual([TICKED])
  })

  it('drops a discovered id the user saw at save time and left unticked', () => {
    // THE regression: both ids are outside the static catalog, and the old
    // filter whitelisted both, so ticking one still listed the other.
    const picked = enabledModelsOf([TICKED], discoveredCatalog(), savedCatalogIds())
    expect(idsOf(picked)).toContain(TICKED)
    expect(idsOf(picked)).not.toContain(UNTICKED_DISCOVERED)
  })

  it('keeps a model discovered AFTER the save even though it is unticked', () => {
    const picked = enabledModelsOf([TICKED], discoveredCatalog(), savedCatalogIds())
    expect(idsOf(picked)).toContain(NEW_AFTER_SAVE)
  })

  it('re-ticking with a fresh snapshot retires the previously-new model', () => {
    // The natural lifecycle: a new model appears unticked, the user opens the
    // card and saves again (with or without ticking it) — the snapshot then
    // includes it, so an unticked one stops being offered.
    const picked = enabledModelsOf([TICKED], discoveredCatalog(), idsOf(discoveredCatalog()))
    expect(idsOf(picked)).toEqual([TICKED])
  })

  it('filters the static catalog the same way when discovery yields nothing', () => {
    const picked = enabledModelsOf(['0'], DOUBAO_MODELS, idsOf(DOUBAO_MODELS))
    expect(idsOf(picked)).toEqual(['0'])
  })
})

describe('catalogAtSaveOf', () => {
  it('returns undefined for an absent, non-array, or empty snapshot', () => {
    expect(catalogAtSaveOf({})).toBeUndefined()
    expect(catalogAtSaveOf({ catalogAtSave: 'nope' })).toBeUndefined()
    expect(catalogAtSaveOf({ catalogAtSave: [] })).toBeUndefined()
  })

  it('drops non-string entries and keeps a well-formed list', () => {
    expect(catalogAtSaveOf({ catalogAtSave: [TICKED, 7, null, UNTICKED_DISCOVERED] }))
      .toEqual([TICKED, UNTICKED_DISCOVERED])
  })
})

describe('store round-trip', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'doubao-filter-'))
    file = join(dir, 'settings.json')
  })

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it('writes the tick list and the snapshot in ONE file', () => {
    saveEnabledModelSelection([TICKED], [TICKED, UNTICKED_DISCOVERED], file)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      enabledModelIds: [TICKED],
      catalogAtSave: [TICKED, UNTICKED_DISCOVERED],
    })
  })

  it('replaces the snapshot on a later save instead of accumulating', () => {
    saveEnabledModelSelection([TICKED], [TICKED, UNTICKED_DISCOVERED], file)
    saveEnabledModelSelection([TICKED, UNTICKED_DISCOVERED], [TICKED, UNTICKED_DISCOVERED, NEW_AFTER_SAVE], file)
    const stored = readStoredSettings(file)
    expect(stored.enabledModelIds).toEqual([TICKED, UNTICKED_DISCOVERED])
    expect(stored.catalogAtSave).toEqual([TICKED, UNTICKED_DISCOVERED, NEW_AFTER_SAVE])
  })

  it('stores NO snapshot when discovery yielded nothing at save time', () => {
    // An empty snapshot would whitelist nothing and re-publish a stale
    // catalog as "new"; absent means the filter is strict instead.
    saveEnabledModelSelection([TICKED], [], file)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ enabledModelIds: [TICKED] })
    expect(readStoredSettings(file).catalogAtSave).toBeUndefined()
  })

  it('lets the stored snapshot win over a stale Loader config', () => {
    saveEnabledModelSelection([TICKED], [TICKED, UNTICKED_DISCOVERED], file)
    const merged = withStoredSettings({ enabledModelIds: ['0'], catalogAtSave: ['0'] }, file)
    expect(merged.enabledModelIds).toEqual([TICKED])
    expect(merged.catalogAtSave).toEqual([TICKED, UNTICKED_DISCOVERED])
  })

  it('end to end: the saved file filters the live catalog down to the ticked model', () => {
    // The exact scenario from the report — save through the store, then filter
    // the discovered catalog the way the discovery registration does.
    saveEnabledModelSelection([TICKED], discoveredCatalog().map((model) => model.id), file)
    const stored = withStoredSettings(undefined, file)
    const picked = enabledModelsOf(effectiveIds(stored), discoveredCatalog(), catalogAtSaveOf(stored))
    expect(idsOf(picked)).toEqual([TICKED])
  })
})
