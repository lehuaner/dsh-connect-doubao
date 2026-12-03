/**
 * The context input's onChange must read `event.currentTarget` SYNCHRONOUSLY.
 *
 * The reported crash was `TypeError: Cannot read properties of null (reading
 * 'value')` the instant a digit was typed, blanking the whole settings section.
 * React clears `currentTarget` on the pooled event once the handler returns, so
 * reading it inside a functional `setState` updater (which runs later) sees
 * null.
 *
 * This is a SOURCE-level assertion because the element tree is only reachable
 * after an async catalog fetch, and the invariant we care about is syntactic:
 * the handler body must capture the value before handing off to the updater.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const source = readFileSync(
  join(process.cwd(), 'src', 'client', 'DoubaoQuotaCard.tsx'),
  'utf8',
)

describe('context input onChange', () => {
  it('never reads event.currentTarget inside a deferred state updater', () => {
    // Every `setX(current => ...)` call in the file must not mention the event.
    const updaterPattern = /set[A-Za-z]+\(\s*(?:\(\s*\w+\s*\)|\w+)\s*=>/g
    const offenders: string[] = []
    let match: RegExpExecArray | null
    while ((match = updaterPattern.exec(source)) !== null) {
      // Look ahead to the end of that updater expression (balanced-ish window).
      const window = source.slice(match.index, match.index + 260)
      if (/event\.currentTarget/.test(window)) offenders.push(window.slice(0, 120))
    }
    expect(offenders).toEqual([])
  })

  it('captures the value before calling the updater', () => {
    // The fixed shape: a local const holding the value, then the setState call.
    expect(source).toMatch(/const\s+next\s*=\s*event\.currentTarget\.value/)
  })

  it('keeps the context input a text field so k/M values round-trip', () => {
    const block = source.slice(source.indexOf('className="dbq-context"'))
    expect(block.slice(0, 900)).toContain('type="text"')
  })
})
