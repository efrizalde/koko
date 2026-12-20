// Diff display settings: per-device, applied the moment they change, never
// synced (`platform/prefs.ts`). The source picker is view state, not a
// setting; these are the reader's standing choices. `layout` is only the
// default: a thread where the reader picked a layout remembers its own on
// the thread itself (`Thread.diff_layout`, kept by its machine), and that
// choice wins here until it is reset to the default.
import { useSyncExternalStore } from 'react'
import type { DiffLayout } from '../../../../packages/koko-client/src/types.ts'
import { readPref, writePref } from '../platform/prefs.ts'

export type { DiffLayout }

export interface DiffSettings {
  layout: DiffLayout
  palette: 'default' | 'colorblind'
  hideWhitespace: boolean
  defaultOpen: boolean
  /** Pick out the changed words inside a paired removed/added line (#302). */
  wordDiff: boolean
  /** Render Markdown files as a rich preview instead of the raw patch (#302). On by default. */
  richMarkdown: boolean
}

const PREF = 'diff.settings'
const DEFAULTS: DiffSettings = { layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true, wordDiff: false, richMarkdown: true }

export function normalizeDiffSettings(value: unknown): DiffSettings {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Partial<DiffSettings>
  return {
    layout: raw.layout === 'split' ? 'split' : 'unified',
    palette: raw.palette === 'colorblind' ? 'colorblind' : 'default',
    hideWhitespace: raw.hideWhitespace === true,
    defaultOpen: raw.defaultOpen !== false,
    wordDiff: raw.wordDiff === true,
    richMarkdown: raw.richMarkdown !== false,
  }
}

let current: DiffSettings = normalizeDiffSettings(readPref<unknown>(PREF, DEFAULTS))
const listeners = new Set<() => void>()
export const diffSettings = () => current
export function setDiffSettings(patch: Partial<DiffSettings>) {
  const next = normalizeDiffSettings({ ...current, ...patch })
  if (JSON.stringify(next) === JSON.stringify(current)) return
  current = next
  writePref(PREF, next)
  for (const listener of [...listeners]) listener()
}
/** The layout a thread's diffs use: its own remembered choice, else the Settings default. */
export function effectiveDiffLayout(threadLayout: DiffLayout | null | undefined, settings: DiffSettings): DiffLayout {
  return threadLayout === 'split' || threadLayout === 'unified' ? threadLayout : settings.layout
}

export function useDiffSettings(): DiffSettings {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => current)
}
