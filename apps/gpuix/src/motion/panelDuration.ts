// Panel animation duration (#271): how long panels take to open and close, per device.
//
// The slider value is the sidebar drawer's open duration in milliseconds (0–400, default 260, today's
// timing). Every panel duration — the sidebar's open/close, the dock's spring and content fade, sheets,
// the environment inset — scales by `value / 260` through `panelDuration`, so the default reproduces the
// current timings exactly and the open/close asymmetry survives at every setting. 0 means panels change
// at once, with no transition frames (`panelsInstant`). OS Reduce Motion always wins: callers keep their
// reduced paths, and `panelsInstant` folds it in. Stored with the app preferences (`platform/prefs.ts`),
// so it follows this device, not the account. `KOKO_PANEL_DURATION_MS` pins it for tests and captures
// (read once, never written, like the appearance pins).
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'
import { REDUCED_MOTION } from '../platform/reducedMotion.ts'

export const PANEL_DURATION_DEFAULT_MS = 260
export const PANEL_DURATION_MAX_MS = 400
const KEY = 'motion.panelDurationMs'

export const normalizePanelDuration = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.min(PANEL_DURATION_MAX_MS, Math.max(0, value)))
    : PANEL_DURATION_DEFAULT_MS

const PIN = process.env.KOKO_PANEL_DURATION_MS !== undefined ? normalizePanelDuration(Number(process.env.KOKO_PANEL_DURATION_MS)) : null
let current = PIN ?? normalizePanelDuration(readPref<unknown>(KEY, PANEL_DURATION_DEFAULT_MS))
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }

export const panelDurationMs = () => current

/** Show a value without saving it (the settings slider previews while held; the commit writes). */
export function previewPanelDurationMs(ms: number) {
  const next = normalizePanelDuration(ms)
  if (next === current) return
  current = next
  emit()
}

export function setPanelDurationMs(ms: number) {
  const next = normalizePanelDuration(ms)
  if (PIN === null) writePref(KEY, next)
  if (next === current) return
  current = next
  emit()
}

export function usePanelDurationMs(): number {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => current,
  )
}

/** A panel duration (seconds) scaled by the setting: identity at the 260 ms default, 0 at 0 ms. */
export const panelDuration = (baseSeconds: number): number => baseSeconds * (current / PANEL_DURATION_DEFAULT_MS)

/** Panels change at once, with no transition frames: Reduce Motion, or the slider at 0. */
export const panelsInstant = (): boolean => REDUCED_MOTION || current === 0
