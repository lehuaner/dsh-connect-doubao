/**
 * The card must produce CONTENT, not just avoid throwing.
 *
 * A blank settings section was reported after the check-in section was added:
 * no error, nothing rendered. The mocked-hook harness can still prove that the
 * component body returns a tree with text in it, which distinguishes "renders
 * empty" from "does not render at all".
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const stateHooks: Array<{ value: unknown; setter: (next: unknown) => void }> = []
let stateCursor = 0
let effectQueue: Array<() => unknown> = []
let effectCursor = 0

vi.mock('react', async () => {
  const actual = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useState: (initial: unknown) => {
      const idx = stateCursor++
      if (stateHooks[idx] === undefined) {
        const slot = {
          value: typeof initial === 'function' ? (initial as () => unknown)() : initial,
          setter: (next: unknown) => {
            slot.value = typeof next === 'function'
              ? (next as (prev: unknown) => unknown)(slot.value)
              : next
          },
        }
        stateHooks[idx] = slot
      }
      return [stateHooks[idx]!.value, stateHooks[idx]!.setter]
    },
    useEffect: (fn: () => unknown) => { effectCursor += 1; effectQueue.push(fn) },
    useCallback: <T>(fn: T) => fn,
    useMemo: <T>(fn: () => T) => fn(),
    useRef: (initial: unknown) => ({ current: initial }),
    useLayoutEffect: (fn: () => unknown) => { effectQueue.push(fn) },
    useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
  }
})

vi.mock('react-dom', () => ({ createPortal: (node: unknown) => node }))

const { DoubaoQuotaCard } = await import('../src/client/DoubaoQuotaCard.tsx')
const { translator, zh } = await import('../src/client/index.ts')

function collectText(node: unknown, out: string[] = []): string[] {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const c of node) collectText(c, out); return out }
  if (typeof node === 'object') {
    const el = node as { type?: unknown; props?: Record<string, unknown> }
    if (typeof el.type === 'function') {
      collectText((el.type as (p: unknown) => unknown)(el.props ?? {}), out)
      return out
    }
    if (el.props?.children !== undefined) collectText(el.props.children, out)
  }
  return out
}

beforeEach(() => {
  stateHooks.length = 0
  stateCursor = 0
  effectQueue = []
  effectCursor = 0
  vi.stubGlobal('document', {
    head: { appendChild: () => {} },
    getElementById: () => ({ id: 'exists' }),
    createElement: () => ({}),
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
  })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', {
    status: 200, headers: { 'content-type': 'application/json' },
  })))
})

describe('DoubaoQuotaCard produces visible content', () => {
  it('renders the card title and the account section', () => {
    const t = translator(zh)
    stateCursor = 0
    const tree = DoubaoQuotaCard({ t: (k, v) => t(k as never, v) })
    const texts = collectText(tree)
    const joined = texts.join(' ')
    expect(joined.length).toBeGreaterThan(20)
    // The card chrome must be present. Check-in is no longer its own section:
    // it renders inline in each account row, so its labels appear only when the
    // accounts list has loaded.
    expect(joined).toContain(zh['card.title'])
    expect(joined).toContain(zh['accounts.title'])
  })
})
