// The OS badge count (#334): the app icon shows how many threads need
// attention, so a backgrounded Koko says when to check it.
//
// The count is the shared attention model's, the same one the sidebar bell
// and attention filter read (`threadAttention.ts`): blocked on approval or
// an answer, failed, or finished unseen, with dismissals honored. It spans
// every thread the app knows (all spaces, all machines): the rail's dots
// already treat other spaces' attention as real, and an OS badge that
// shrank when a view filter changed would be a wrong number. View filters
// (space, machine, text) narrow the sidebar, never the badge.
//
// Viewing or dismissing a thread updates the same signals the model reads,
// so the badge decrements without a restart. The toggle is a per-device
// preference (`platform/prefs.ts`), like the panel duration: the badge is
// this installation's icon. `KOKO_OS_BADGE` pins it for tests and captures
// (read once, never written).
import { useSyncExternalStore } from 'react'
import { attentionItems, type AttentionSignals } from '../../../../packages/koko-client/src/threadAttention.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { osBadge } from '../native/badge.ts'
import { readPref, writePref } from '../platform/prefs.ts'
import { getNav, subscribeNav } from '../nav/store.ts'
import { getState, subscribe } from '../state.ts'

const KEY = 'badge.enabled'

export const normalizeBadgeEnabled = (value: unknown): boolean => typeof value === 'boolean' ? value : true

const PIN = process.env.KOKO_OS_BADGE !== undefined ? process.env.KOKO_OS_BADGE !== '0' : null
let enabled = PIN ?? normalizeBadgeEnabled(readPref<unknown>(KEY, true))
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }

export const osBadgeEnabled = (): boolean => enabled

export function setOsBadgeEnabled(next: boolean) {
  if (PIN === null) writePref(KEY, next)
  if (next === enabled) return
  enabled = next
  emit()
}

export function useOsBadgeEnabled(): boolean {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => enabled,
  )
}

/** How many threads need attention: the shared model's items, counted. */
export function badgeCount(threads: readonly Thread[], signals: AttentionSignals): number {
  return attentionItems(threads, signals).length
}

export interface BadgeWatcherDeps {
  threads: () => readonly Thread[]
  signals: () => AttentionSignals
  enabled: () => boolean
  /** Put a count on the icon (0 clears). */
  apply: (count: number) => void
  /** Fires when threads or signals may have changed. Returns an unsubscribe. */
  subscribe: (listener: () => void) => () => void
  /** Fires when the toggle changes. Returns an unsubscribe. */
  subscribeEnabled: (listener: () => void) => () => void
}

/**
 * Keeps the icon in step with the attention model: recomputes on every
 * change, applies only when the count (or the toggle) actually moved, and
 * clears on stop. A disabled badge applies 0 once, then stays quiet.
 */
export function createBadgeWatcher(deps: BadgeWatcherDeps) {
  let applied: number | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  const refresh = () => {
    const count = deps.enabled() ? badgeCount(deps.threads(), deps.signals()) : 0
    if (count === applied) return
    applied = count
    deps.apply(count)
  }
  // State changes arrive in bursts (a busy agent's event stream); one
  // trailing recompute per burst is plenty for a badge.
  const schedule = () => {
    if (timer) return
    timer = setTimeout(() => { timer = null; refresh() }, 150)
  }
  const stops = [deps.subscribe(schedule), deps.subscribeEnabled(refresh)]
  refresh()
  return {
    refresh,
    stop() {
      for (const stop of stops) stop()
      if (timer) { clearTimeout(timer); timer = null }
      if (applied) { applied = 0; deps.apply(0) }
    },
  }
}

let watcher: ReturnType<typeof createBadgeWatcher> | null = null

/** Follow the attention model onto the app icon. Called once by the app shell, next to `startAgentToasts`. */
export function startOsBadge() {
  if (watcher || !osBadge.supported) return
  watcher = createBadgeWatcher({
    threads: () => getState().threads,
    signals: () => {
      const nav = getNav()
      return { unread: nav.unread, attentionDismissals: nav.attentionDismissals, pending: nav.pending }
    },
    enabled: osBadgeEnabled,
    apply: (count) => osBadge.set(count),
    subscribe: (listener) => {
      const stops = [subscribe(listener), subscribeNav(listener)]
      return () => { for (const stop of stops) stop() }
    },
    subscribeEnabled: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  // A dock badge outlives the process; quitting must not leave a stale count.
  process.on('exit', () => watcher?.stop())
}
