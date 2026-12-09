// Diff display settings: per-device, applied the moment they change, never
// synced (`platform/prefs.ts`). The source picker is view state, not a
// setting; these are the reader's standing choices.
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'

export interface DiffSettings {
  layout: 'unified' | 'split'
  palette: 'default' | 'colorblind'
  hideWhitespace: boolean
  defaultOpen: boolean
}

const PREF = 'diff.settings'
const DEFAULTS: DiffSettings = { layout: 'unified', palette: 'default', hideWhitespace: false, defaultOpen: true }

export function normalizeDiffSettings(value: unknown): DiffSettings {
  const raw = (typeof value === 'object' && value !== null ? value : {}) as Partial<DiffSettings>
  return {
    layout: raw.layout === 'split' ? 'split' : 'unified',
    palette: raw.palette === 'colorblind' ? 'colorblind' : 'default',
    hideWhitespace: raw.hideWhitespace === true,
    defaultOpen: raw.defaultOpen !== false,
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
export function useDiffSettings(): DiffSettings {
  return useSyncExternalStore((listener) => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => current)
}
