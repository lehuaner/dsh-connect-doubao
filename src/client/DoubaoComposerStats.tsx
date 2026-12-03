/**
 * Composer dock contributions merged from the former `dsh-quota-dock-doubao`
 * bundle into `dsh-connect-doubao`.
 *
 *  - `activity` pill (id + order 0): replaces the host's DSH-core tok/s reading
 *    with Doubao's own throughput for the CURRENT DSH session. The host pill
 *    divides output tokens by a collapsed decode window on task turns, which
 *    showed figures such as 300,000 tok/s; Doubao's own stats use an honest
 *    window and are keyed by the real `session_id`.
 *  - `conversation.input.left` badge (order 31): the available-credit badge,
 *    unchanged from the former quota-dock plugin.
 *
 * Both hide themselves unless the active model is Doubao. No host files and no
 * other plugin are modified; all data comes from this plugin's own read-only
 * HTTP routes.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { DoubaoQuotaView, DoubaoStatsView } from './contract.ts'
import { DOUBAO_QUOTA_PATH, DOUBAO_STATS_PATH } from './contract.ts'
import { isDoubaoProviderId, useDoubaoCatalog } from './DoubaoCatalogStore.ts'
import type { ModelSelectionProjection } from './DoubaoRateControls.tsx'

const CREDIT_REFRESH_MS = 60_000
const STATS_REFRESH_MS = 3_000

/** The host `sessionStats` projection — every field here is authoritative. */
interface HostSessionStats {
  turns: number
  steps: number
  llmMs: number
  toolMs: number
  ttftMs: number
  ttftSteps: number
  decodeMs: number
  decodeTokens: number
}

/** The host `tokenUsage` projection wire view — flat buckets (state.totals). */
interface HostTokenUsage {
  outputTokens: number
  uncachedInputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

type UseProjection = <K extends 'modelSelection' | 'sessionStats' | 'tokenUsage'>(key: K) =>
  (K extends 'modelSelection' ? ModelSelectionProjection
    : K extends 'tokenUsage' ? HostTokenUsage
    : HostSessionStats) | undefined

interface DockProps {
  sessionId?: string | undefined
  useProjection?: UseProjection
}

function currentSelection(useProjection: UseProjection | undefined): ModelSelectionProjection | undefined {
  if (useProjection === undefined) return undefined
  try {
    return useProjection('modelSelection')
  } catch {
    return undefined
  }
}

/**
 * True only when the LAST USED model belongs to Doubao. We deliberately ignore
 * `next` (the picker's hovered/pending selection): the stats pill must describe
 * the model that actually produced the current conversation's tokens, not what
 * the user is merely about to switch to.
 */
function isDoubaoSelected(useProjection: UseProjection | undefined): boolean {
  const selection = currentSelection(useProjection)
  const last = selection?.lastUsed
  return last !== undefined && isDoubaoProviderId(last.provider)
}

/** DSH's own formatter: whole tokens from ten up, one decimal below. */
function formatTpsNumber(tps: number): string {
  const clamped = Math.max(0, tps)
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10)
}

function formatTps(value: number | null | undefined): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return `${formatTpsNumber(value)} tok/s`
}

/** Host-identical compact duration: 45.2s under a minute, 2m42s beyond. */
function formatDuration(ms: number): string {
  const s = ms / 1_000
  if (s < 60) return `${Math.round(s * 10) / 10}秒`
  const whole = Math.round(s)
  return `${Math.floor(whole / 60)}分${whole % 60}秒`
}

/** Read the authoritative host sessionStats projection. */
function readSessionStats(useProjection: UseProjection | undefined): HostSessionStats | undefined {
  if (useProjection === undefined) return undefined
  try {
    return useProjection('sessionStats') as HostSessionStats | undefined
  } catch {
    return undefined
  }
}

/** Read the authoritative host tokenUsage projection (persisted, survives reload). */
function readTokenUsage(useProjection: UseProjection | undefined): HostTokenUsage | undefined {
  if (useProjection === undefined) return undefined
  try {
    return useProjection('tokenUsage') as HostTokenUsage | undefined
  } catch {
    return undefined
  }
}

/**
 * Honest fallback speed from PERSISTED projections only, so it works even
 * after a host restart (when the plugin's in-memory stats are empty) and for
 * old sessions. Doubao task turns deliver their whole answer in one final
 * burst, which collapses the host's decode window (first token ≈ message
 * time) and yields absurd values like 347,582 tok/s. We instead divide the
 * total output tokens by the total MODEL wall time (`llmMs`), which is real
 * and never collapses: it is the same whole-turn-average口径 the Doubao card
 * has always used. `llmMs` includes TTFT and tool waiting, so this is a
 * conservative whole-session average, not the model's peak decode speed.
 */
function honestSpeedFromProjection(stats: HostSessionStats | undefined, usage: HostTokenUsage | undefined): string | null {
  if (stats === undefined || usage === undefined) return null
  const outputTokens = usage.outputTokens
  if (typeof outputTokens !== 'number' || outputTokens <= 0) return null
  if (typeof stats.llmMs !== 'number' || stats.llmMs <= 0) return null
  return formatTps(outputTokens / (stats.llmMs / 1000))
}

/* Pill styling lives in the injected stylesheet (styles.ts), keyed by
   [data-doubao-tps]. It MUST be CSS, not inline: inline styles outrank the
   stylesheet :hover rule and silently kill hover/expanded feedback. */

/**
 * Host-shaped ActivityPill, but with ONLY the speed value replaced by Doubao's
 * honest per-session reading. Turns, steps, LLM/tool time and TTFT all come
 * from the host `sessionStats` projection unchanged, so the information is
 * exactly as complete as the official pill (label + click-open dialog).
 */
function StatsPill({
  counts, speed, stats,
}: {
  counts: string | null
  speed: string
  stats: HostSessionStats | undefined
}) {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLSpanElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const [panelPos, setPanelPos] = useState<CSSProperties>({})
  const full = counts !== null ? `${counts} · ${speed}` : speed

  /** Place the panel above the pill (or below if there is no room), in raw px. */
  const toggleOpen = (): void => {
    if (!open && rootRef.current !== null) {
      const r = rootRef.current.getBoundingClientRect()
      const margin = 12
      const gap = 8
      // Approximate panel height; the CSS clamps it to the viewport anyway.
      const estimatedH = 180
      const spaceAbove = r.top - margin - gap
      const left = Math.max(margin, Math.min(r.left, window.innerWidth - 300 - margin))
      if (spaceAbove >= estimatedH) {
        setPanelPos({ top: 'auto', bottom: `${window.innerHeight - r.top + gap}px`, left: `${left}px`, right: 'auto' })
      } else {
        setPanelPos({ top: `${r.bottom + gap}px`, bottom: 'auto', left: `${left}px`, right: 'auto' })
      }
    }
    setOpen(!open)
  }

  useEffect(() => {
    if (!open) return undefined
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') setOpen(false) }
    const onClick = (e: MouseEvent): void => {
      const target = e.target
      if (target instanceof Node
        && rootRef.current?.contains(target) !== true
        && panelRef.current?.contains(target) !== true) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('click', onClick, true)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onClick, true)
    }
  }, [open])

  return (
    <span ref={rootRef} data-composer-stat="activity" data-doubao-tps="1">
      <button
        type="button"
        aria-label={full}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={toggleOpen}
      >
        <svg width={16} height={16} data-icon="dsw-icon-gauge-outline-regular" aria-hidden="true">
          <use href="#dsw-icon-gauge-outline-regular"></use>
        </svg>
        <span className="dbq-stat-label">
          {counts !== null ? <>{counts}<span className="dbq-stat-sep" aria-hidden>·</span></> : null}
          {speed}
        </span>
      </button>
      {open && createPortal(
        <div
          ref={panelRef}
          className="dbq-stat-panel"
          role="dialog"
          aria-label="会话统计"
          style={panelPos}
        >
          <div className="dbq-stat-title">
            <span>会话统计</span>
            {counts !== null && <span className="dbq-stat-title-value">{counts}</span>}
          </div>
          <div className="dbq-stat-rule" />
          <dl className="dbq-stat-details" data-session-stats-details>
            {stats !== undefined && stats.llmMs > 0 && (
              <><dt>模型用时</dt><dd>{formatDuration(stats.llmMs)}</dd></>
            )}
            {stats !== undefined && stats.toolMs > 0 && (
              <><dt>工具调用用时</dt><dd>{formatDuration(stats.toolMs)}</dd></>
            )}
            {stats !== undefined && stats.ttftSteps > 0 && (
              <><dt>首 token 平均（TTFT）</dt><dd>{formatDuration(stats.ttftMs / stats.ttftSteps)}</dd></>
            )}
            <dt>输出速度（TPS）</dt><dd>{speed}</dd>
          </dl>
        </div>,
        document.body,
      )}
    </span>
  )
}

/* ------------------------------------------------------------------ *
 * Shared, component-count-independent polling stores
 * ------------------------------------------------------------------ */

let quotaSnapshot: DoubaoQuotaView | undefined
const quotaListeners = new Set<(value: DoubaoQuotaView | undefined) => void>()
let quotaFetching = false
let quotaTimer: ReturnType<typeof setInterval> | undefined
let quotaSubscribers = 0

async function refreshQuota(): Promise<void> {
  if (quotaFetching) return
  quotaFetching = true
  try {
    const response = await fetch(DOUBAO_QUOTA_PATH, { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    quotaSnapshot = await response.json() as DoubaoQuotaView
    for (const listener of quotaListeners) listener(quotaSnapshot)
  } catch {
    // Keep the last known reading; the badge simply stops updating.
  } finally {
    quotaFetching = false
  }
}

function subscribeQuota(listener: (value: DoubaoQuotaView | undefined) => void): () => void {
  quotaListeners.add(listener)
  if (quotaSnapshot !== undefined) listener(quotaSnapshot)
  quotaSubscribers += 1
  if (quotaTimer === undefined) quotaTimer = setInterval(() => void refreshQuota(), CREDIT_REFRESH_MS)
  return () => {
    quotaListeners.delete(listener)
    quotaSubscribers -= 1
    if (quotaSubscribers <= 0 && quotaTimer !== undefined) {
      clearInterval(quotaTimer)
      quotaTimer = undefined
    }
  }
}

let statsSnapshot: DoubaoStatsView | undefined
const statsListeners = new Set<(value: DoubaoStatsView | undefined) => void>()
let statsFetching = false
let statsTimer: ReturnType<typeof setInterval> | undefined
let statsSubscribers = 0

async function refreshStats(): Promise<void> {
  if (statsFetching) return
  statsFetching = true
  try {
    const response = await fetch(DOUBAO_STATS_PATH, { headers: { Accept: 'application/json' } })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    statsSnapshot = await response.json() as DoubaoStatsView
    for (const listener of statsListeners) listener(statsSnapshot)
  } catch {
    // Keep the last known reading.
  } finally {
    statsFetching = false
  }
}

function subscribeStats(listener: (value: DoubaoStatsView | undefined) => void): () => void {
  statsListeners.add(listener)
  if (statsSnapshot !== undefined) listener(statsSnapshot)
  statsSubscribers += 1
  if (statsTimer === undefined) statsTimer = setInterval(() => void refreshStats(), STATS_REFRESH_MS)
  return () => {
    statsListeners.delete(listener)
    statsSubscribers -= 1
    if (statsSubscribers <= 0 && statsTimer !== undefined) {
      clearInterval(statsTimer)
      statsTimer = undefined
    }
  }
}

/* ------------------------------------------------------------------ *
 * activity pill — Doubao tps for the current DSH session
 * ------------------------------------------------------------------ */

function sessionTpsOf(stats: DoubaoStatsView | undefined, sessionId: string | undefined): string | null {
  if (stats === undefined || sessionId === undefined || sessionId === '') return null
  const entry = stats.bySessionId?.find(item => item.sessionId === sessionId)
  if (entry === undefined) return null
  return formatTps(entry.lastTps ?? entry.tps)
}

export function DoubaoTpsPill(props: DockProps) {
  const active = isDoubaoSelected(props.useProjection)
  const [stats, setStats] = useState(statsSnapshot)
  const [anchor, setAnchor] = useState<HTMLSpanElement | null>(null)
  const sessionId = props.sessionId

  useEffect(() => {
    if (!active) return undefined
    const unsubscribe = subscribeStats(setStats)
    void refreshStats()
    return unsubscribe
  }, [active])

  /**
   * Only while a Doubao model is last used do we mark the composer dock so the
   * scoped CSS hides the HOST `activity` pill. The marker lives on the dock and
   * is removed on unmount/selection change, so every other provider keeps the
   * untouched host pill (counts + stats dialog). We never register under the
   * host's `activity` id — that would shadow it for EVERY session.
   */
  useEffect(() => {
    if (anchor === null) return undefined
    const dock = anchor.closest('[data-composer-dock]') as HTMLElement | null
    if (dock !== null && active) dock.classList.add('dbq-doubao-dock')
    return () => {
      if (dock !== null) dock.classList.remove('dbq-doubao-dock')
    }
  }, [anchor, active])

  // All figures except speed come from the host projection, unchanged.
  const hostStats = readSessionStats(props.useProjection)
  const counts = hostStats !== undefined && hostStats.steps > 0
    ? `${hostStats.turns} 轮 ${hostStats.steps} 步`
    : null

  // Prefer the plugin's own per-session tps; fall back to an honest speed
  // computed from PERSISTED projections so a host restart / old session never
  // falls back to the host's absurd collapsed-window value.
  const reading = !active ? null
    : (sessionTpsOf(stats, sessionId)
      ?? honestSpeedFromProjection(hostStats, readTokenUsage(props.useProjection)))
  if (reading === null) return null

  return (
    <span ref={setAnchor}>
      <StatsPill counts={counts} speed={reading} stats={hostStats} />
    </span>
  )
}

/* ------------------------------------------------------------------ *
 * credit badge — merged from dsh-quota-dock-doubao
 * ------------------------------------------------------------------ */

function formatCredits(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return value.toLocaleString('en-US')
}

function fmtTime(ms: unknown): string | null {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return null
  try {
    return new Date(ms).toLocaleString()
  } catch {
    return null
  }
}

function windowLine(label: string, window: { resetsAt?: unknown; startsOnUse?: unknown; remainingPercent?: unknown } | undefined | null): string | null {
  if (window === undefined || window === null) return null
  const parts: string[] = []
  const reset = fmtTime(window.resetsAt)
  if (reset !== null) parts.push(`到期 ${reset}`)
  else if (window.startsOnUse === true) parts.push('开始使用后计时')
  if (typeof window.remainingPercent === 'number' && Number.isFinite(window.remainingPercent)) {
    parts.push(`剩余 ${Math.round(window.remainingPercent)}%`)
  }
  return parts.length === 0 ? null : `${label}：${parts.join('，')}`
}

function QuotaTip({ quota }: { quota: DoubaoQuotaView | undefined }) {
  if (quota === undefined) return null
  const lines: string[] = []
  const plan = typeof quota.plan === 'string' && quota.plan !== '' ? `套餐：${quota.plan}` : null
  if (plan !== null) lines.push(quota.exhausted === true ? `${plan}　（额度已用尽）` : plan)
  const windows = quota.windows as
    | { package?: { resetsAt?: unknown; startsOnUse?: unknown; remainingPercent?: unknown }; incentive?: Array<{ resetsAt?: unknown; startsOnUse?: unknown; remainingPercent?: unknown }> }
    | undefined
  const base = windowLine('基础额度', windows?.package)
  if (base !== null) lines.push(base)
  if (Array.isArray(windows?.incentive)) {
    windows!.incentive!.slice(0, 3).forEach((item, index) => {
      const line = windowLine(`赠送额度 ${index + 1}`, item)
      if (line !== null) lines.push(line)
    })
  }
  if (typeof quota.error === 'string' && quota.error !== '') lines.push(`读取失败：${quota.error}`)
  if (lines.length === 0) return null
  return (
    <div
      data-role="tip"
      style={{
        position: 'fixed', zIndex: 1000, width: 280, borderRadius: 10,
        border: '0.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))',
        background: 'var(--dsw-alias-bg-layer-1, #1e1e1e)',
        boxShadow: '0 8px 28px rgba(0,0,0,.4)', padding: 10,
        fontSize: 12, lineHeight: 1.7, pointerEvents: 'none',
      }}
    >
      {lines.map((line, index) => <div key={index}>{line}</div>)}
    </div>
  )
}

export function DoubaoCreditBadge(props: DockProps) {
  const active = isDoubaoSelected(props.useProjection)
  // Also respect the model catalog store used by the rest of the plugin so the
  // badge never appears for a non-Doubao provider.
  useDoubaoCatalog()
  const [quota, setQuota] = useState(quotaSnapshot)
  const [hover, setHover] = useState(false)
  const btnRef = useRef<HTMLSpanElement>(null)

  useEffect(() => {
    if (!active) return undefined
    const unsubscribe = subscribeQuota(setQuota)
    void refreshQuota()
    return unsubscribe
  }, [active])

  useLayoutEffect(() => {
    if (!hover || btnRef.current === null) return
    const tip = btnRef.current.querySelector('[data-role="tip"]') as HTMLElement | null
    if (tip === null) return
    const rect = btnRef.current.getBoundingClientRect()
    const above = rect.top > 420
    tip.style.top = above ? '' : `${rect.bottom + 8}px`
    tip.style.bottom = above ? `${window.innerHeight - rect.top + 8}px` : ''
    tip.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - 290))}px`
  }, [hover, quota])

  if (!active) return null
  const available = formatCredits(quota?.available)
  const label = available !== null ? `可用 ${available}` : '额度 …'
  return (
    <span
      ref={btnRef}
      data-composer-stat="doubao-quota-dock"
      style={{ display: 'inline-flex', position: 'relative' }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
    >
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, color: 'var(--dsw-alias-label-tertiary, #999)', fontSize: 12, padding: '2px 6px', borderRadius: 6, fontVariantNumeric: 'tabular-nums', cursor: 'default' }}>
        ⚡ {label}
      </span>
      {hover ? <QuotaTip quota={quota} /> : null}
    </span>
  )
}
