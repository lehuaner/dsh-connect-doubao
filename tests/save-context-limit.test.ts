/**
 * The save route must accept a contextLimits write.
 *
 * Reported 2026-12-02: typing a context limit and pressing Enter (or blurring)
 * silently reverted to the previous value. Root cause was the route's field
 * allow-list — `contextLimits` was missing, so every save answered 400 and the
 * card fell back to the stored value.
 *
 * These are source-level assertions because the invariant is a literal set plus
 * a shape check; the route itself is exercised end-to-end by the running host.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { CONTEXT_LIMITS_FIELD, contextLimitsOf } from '../src/doubao-config.ts'

const source = readFileSync(join(process.cwd(), 'src', 'doubao-status.ts'), 'utf8')

describe('save route accepts contextLimits', () => {
  it('lists the field in WRITABLE_FIELDS', () => {
    const match = /const WRITABLE_FIELDS = new Set\(\[([^\]]+)\]\)/.exec(source)
    expect(match).not.toBeNull()
    expect(match![1]).toContain("'contextLimits'")
  })

  it('shape-checks it as an id→tokens map, not a boolean', () => {
    // The contextLimits branch must exist and reject non-numeric values.
    expect(source).toMatch(/field === 'contextLimits'/)
    expect(source).toMatch(/tokens >= 1000/)
    expect(source).toMatch(/typeof tokens === 'number'/)
  })

  it('keeps the field name in sync with the config module', () => {
    expect(CONTEXT_LIMITS_FIELD).toBe('contextLimits')
    expect(source).toContain("'contextLimits'")
  })
})

describe('contextLimitsOf normalises a written map', () => {
  it('keeps numeric limits', () => {
    expect(contextLimitsOf({ contextLimits: { '5': 256000 } })).toEqual({ '5': 256000 })
  })

  it('drops non-numeric entries', () => {
    // The normaliser only requires a finite positive number; the route's stricter
    // `>= 1000` floor is what guards the write path.
    const limits = contextLimitsOf({
      contextLimits: { '5': 256000, bad: 'x' },
    } as unknown)
    expect(limits).toEqual({ '5': 256000 })
  })
})
