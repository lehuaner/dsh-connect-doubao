/**
 * Diagnostic trace for a 「工作任务」 — off unless asked for.
 *
 * WHY THIS EXISTS. A task turn spans several HTTP requests and two independent
 * channels (the chat SSE stream and the `tool_local` polling), and the two sides
 * report the same turn very differently:
 *
 *   DSH     — a tool card, then `returned a completed response with no content`
 *   Doubao  — minutes of 「工具调用 → 等待」, ending in 「本机连接断开了」
 *
 * Nothing in either UI shows WHY they disagree, and the plugin's own `stderr`
 * goes nowhere a user can read. This module writes an ordered, human-readable
 * trace of everything the plugin did, to ONE file, so a mismatch can be explained
 * instead of guessed.
 *
 * ENABLING IT. Set `DSH_DOUBAO_TRACE_LOG=1` in the host environment and restart.
 * The file is `~/.dsh/doubao-task-trace.log`; `DSH_DOUBAO_TRACE_FILE` overrides
 * the path. Off by default: a task writes tens of lines per turn and none of it
 * belongs on a normal user's disk.
 *
 * WHAT IT DELIBERATELY DOES NOT LOG. No cookie values, no `msToken`, no
 * credentials, and no full tool payloads — file CONTENTS are never written, only
 * sizes and names. A trace that leaks the user's files is worse than no trace.
 *
 * @module dsh-connect-doubao/trace
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Whether tracing is on. Read per call so a long-lived host can be flipped. */
export function traceEnabled(): boolean {
  const flag = process.env.DSH_DOUBAO_TRACE_LOG
  return flag === undefined ? false : /^(1|true|on|yes)$/i.test(flag.trim())
}

/**
 * Also mirror to `stderr`.
 *
 * Useful when the host's own console is being watched; the file is the source of
 * truth either way, because DSH's GUI does not surface `stderr`.
 */
function mirrorToStderr(): boolean {
  return process.env.DSH_DOUBAO_TRACE_STDERR === '1'
}

function tracePath(): string {
  return process.env.DSH_DOUBAO_TRACE_FILE ?? join(homedir(), '.dsh', 'doubao-task-trace.log')
}

/** Monotonic-ish clock: relative milliseconds since the first trace line. */
let startedAt: number | undefined

function stamp(): string {
  const now = Date.now()
  if (startedAt === undefined) startedAt = now
  const rel = String(now - startedAt).padStart(6, ' ')
  return `+${rel}ms ${new Date(now).toISOString().slice(11, 23)}`
}

/**
 * Replace anything that must not reach disk.
 *
 * Cookie/credential names are scrubbed by KEY, not by value, so a value can never
 * be recognised too late. Long strings are truncated: a trace is for shape, not
 * for content.
 */
function scrub(value: unknown, depth = 0): unknown {
  if (depth > 4) return '…'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') {
    return value.length > 1600 ? `${value.slice(0, 1600)}…(${String(value.length)} chars)` : value
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  /**
   * Array cap 60, not 12.
   *
   * The tool-declaration arrays (`declared`) are alphabetically sorted and DSH
   * declares ~47 tools — `pwsh` sits at index ~24, INVISIBLE under a 12-item
   * cap. Every "why did Bash not map" investigation stalled on exactly this:
   * the log could not show whether the shell tool was declared at all.
   */
  if (Array.isArray(value)) return value.slice(0, 60).map((entry) => scrub(entry, depth + 1))
  if (typeof value === 'object') {
    const secret = /cookie|session|token|secret|authorization|password|bearer/i
    const out: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = secret.test(key) ? '<redacted>' : scrub(entry, depth + 1)
    }
    return out
  }
  return String(value)
}

/**
 * One trace line.
 *
 * `scope` groups a turn's lines (`task`, `tool`, `stream`, `shim`, `identity`) and
 * `event` is what happened. `detail` is scrubbed before it is written — the
 * caller may pass anything.
 */
export function trace(scope: string, event: string, detail?: unknown): void {
  if (!traceEnabled()) return
  const line = `[${stamp()}] [${scope}] ${event}`
    + (detail === undefined ? '' : ` ${JSON.stringify(scrub(detail))}`)
    + '\n'
  try {
    const path = tracePath()
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, line)
  } catch {
    /* diagnostics must never break a request */
  }
  if (mirrorToStderr()) {
    try { process.stderr.write(line) } catch { /* ignore */ }
  }
}

/**
 * Trace a section with a beginning and an end.
 *
 * Returns a function to call when the section finishes; it records elapsed time,
 * which is the number that tells a hang from a slow step.
 */
export function traceSpan(scope: string, event: string, detail?: unknown): (extra?: unknown) => void {
  if (!traceEnabled()) return () => {}
  const begun = Date.now()
  trace(scope, `${event} :: start`, detail)
  return (extra?: unknown) => {
    trace(scope, `${event} :: done`, { ms: Date.now() - begun, ...(extra === undefined ? {} : { result: extra }) })
  }
}

/** Reset the relative clock — used by tests. */
export function __resetTraceClock(): void {
  startedAt = undefined
}