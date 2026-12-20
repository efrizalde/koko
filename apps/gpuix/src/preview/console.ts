// Preview console (#217): the bounded buffer behind the panel. File pages
// report through the bridge the daemon injects, from load on, so opening the
// panel later still shows early errors. Server pages (dev servers and
// forwarded ports) cannot be injected, so an observer in the isolated world
// reports their uncaught errors, rejections, and failed resources instead;
// their console calls stay in the page. One buffer per preview session; a
// new page starts empty, so entries never leak across sessions or machines.
import { PREVIEW_BRIDGE_MAX_MESSAGE, PREVIEW_BRIDGE_MAX_SOURCE, type PreviewConsoleLevel } from '../../../../packages/koko-client/src/previewTarget.ts'

export interface ConsoleEntry {
  level: PreviewConsoleLevel
  message: string
  /** Source location the page reported, empty when none. */
  at: string
  /** When Koko received it, epoch ms. */
  receivedAt: number
}

export type ConsoleFilter = 'all' | 'log' | 'warn' | 'error'

export const CONSOLE_MAX_ENTRIES = 300

export interface ConsoleBuffer {
  entries: ConsoleEntry[]
  /** Entries dropped because the buffer was full. */
  dropped: number
}

export const emptyConsole: ConsoleBuffer = { entries: [], dropped: 0 }

export function appendConsole(buffer: ConsoleBuffer, entry: ConsoleEntry): ConsoleBuffer {
  const entries = [...buffer.entries, entry]
  const overflow = entries.length - CONSOLE_MAX_ENTRIES
  if (overflow <= 0) return { entries, dropped: buffer.dropped }
  return { entries: entries.slice(overflow), dropped: buffer.dropped + overflow }
}

export function filterConsole(entries: readonly ConsoleEntry[], filter: ConsoleFilter): ConsoleEntry[] {
  if (filter === 'all') return [...entries]
  if (filter === 'log') return entries.filter(entry => entry.level === 'log' || entry.level === 'info' || entry.level === 'debug')
  return entries.filter(entry => entry.level === filter)
}

const pad = (value: number) => String(value).padStart(2, '0')

export function consoleTime(receivedAt: number): string {
  const date = new Date(receivedAt)
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

/** Plain text for Copy: one line per entry, level, time, message, source. */
export function consoleText(entries: readonly ConsoleEntry[], dropped = 0): string {
  const lines = entries.map(entry => `${consoleTime(entry.receivedAt)} ${entry.level} ${entry.message}${entry.at ? ` (${entry.at})` : ''}`)
  if (dropped > 0) lines.unshift(`${dropped} earlier ${dropped === 1 ? 'entry' : 'entries'} dropped`)
  return lines.join('\n')
}

/** One error a server page reported through the isolated world. */
export interface ConsoleReport { message: string; at: string }

/** A server page report is page data, so it is bounded again here, the same
 *  caps the file bridge uses. Anything else is dropped, never shown. */
export function validateConsoleReport(data: unknown): ConsoleReport | null {
  if (!data || typeof data !== 'object') return null
  const { kind, message, at } = data as Record<string, unknown>
  if (kind !== 'console-error') return null
  if (typeof message !== 'string' || !message || message.length > PREVIEW_BRIDGE_MAX_MESSAGE) return null
  if (typeof at !== 'string' || at.length > PREVIEW_BRIDGE_MAX_SOURCE) return null
  return { message, at }
}

/**
 * Installed in a server page's isolated world (`webHost.frame`), like the
 * page-state observer in `polish.ts`: the page shares the DOM but cannot
 * reach this script's globals or the `kokoFrame` handler it reports
 * through. Error events reach listeners in every world, so uncaught
 * exceptions and failed resources are seen without touching the page's own
 * console, which no isolated script can read. Installed after load, so an
 * error thrown while the page first parsed is missed; the panel says so.
 * Self-contained: `Surface.tsx` serializes it into the page.
 */
export function installConsoleObserver() {
  const w = window as unknown as {
    __kokoConsole?: boolean
    webkit?: { messageHandlers?: { kokoFrame?: { postMessage(data: unknown): void } } }
  }
  if (w.__kokoConsole) return
  w.__kokoConsole = true
  const report = (message: string, at = '') => {
    try {
      w.webkit?.messageHandlers?.kokoFrame?.postMessage({
        kind: 'console-error',
        message: String(message).slice(0, 2000),
        at: String(at).slice(0, 512),
      })
    } catch { /* the host is gone; nothing to tell */ }
  }
  const fmt = (value: unknown): string => {
    try {
      if (value instanceof Error) return `${value.name || 'Error'}: ${value.message || ''}`
      if (typeof value === 'string') return value
      if (value === null || value === undefined || typeof value !== 'object') return String(value)
      const text = JSON.stringify(value)
      return text === undefined ? String(value) : text
    } catch {
      try { return String(value) } catch { return '[unprintable]' }
    }
  }
  window.addEventListener('error', event => {
    const target = event.target as (EventTarget & { src?: string; href?: string }) | null
    if (target && target !== window && (target.src || target.href)) {
      report(`Failed to load ${target.src || target.href}`, target.src || target.href)
      return
    }
    if (event.message) report(event.message, event.filename ? event.filename + (event.lineno ? `:${event.lineno}` : '') : '')
  }, true)
  window.addEventListener('unhandledrejection', event => {
    report(`Unhandled rejection: ${fmt(event.reason).slice(0, 500)}`)
  })
}
