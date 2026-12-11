// Whether limit bars and rings fill by the share used or the share remaining.
// One choice for every desktop limit surface (usage page, rail, account rings,
// composer meter), kept in the shell's per-environment store beside the other
// usage preferences. Desktop has always filled by what is left, so that stays
// the starting direction until the reader picks the other one.
import { useSyncExternalStore } from 'react'
import { normalizeLimitFillMode, type LimitFillMode } from '../shared/lib/providerUsage.ts'
import { load, save } from '../pulls/persist.ts'

export type { LimitFillMode }

const KEY = 'usage.fill-mode'
/** Desktop's long-standing direction; existing readers keep it until they switch. */
export const DESKTOP_DEFAULT_FILL_MODE: LimitFillMode = 'remaining'

let mode: LimitFillMode = normalizeLimitFillMode(load(KEY, null), DESKTOP_DEFAULT_FILL_MODE)
const listeners = new Set<() => void>()

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

/** The current fill direction; bars re-render the moment it changes. */
export function useLimitFillMode(): LimitFillMode {
  return useSyncExternalStore(subscribe, () => mode, () => mode)
}

/** Switch every limit bar at once, and remember the choice across restarts. */
export function setLimitFillMode(next: LimitFillMode) {
  if (next === mode) return
  mode = next
  save(KEY, next)
  listeners.forEach(fn => fn())
}
