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
import { getNav, navAttentionSignals, subscribeNav } from '../nav/store.ts'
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
  /** Put a count on the icon (0 clears). False when the platform refused it. */
  apply: (count: number) => boolean
  /** Fires when threads or signals may have changed. Returns an unsubscribe. */
  subscribe: (listener: () => void) => () => void
  /** Fires when the toggle changes. Returns an unsubscribe. */
  subscribeEnabled: (listener: () => void) => () => void
  /** Fires only when the window regains focus. Returns an unsubscribe. */
  subscribeFocus: (listener: () => void) => () => void
}

/**
 * Keeps the icon in step with the attention model: recomputes on every
 * change, applies only when the count (or the toggle) actually moved, and
 * clears on stop. A disabled badge applies 0 once, then stays quiet.
 *
 * A count the platform refused (the dock tile not reachable yet, no
 * session bus) is remembered as unapplied, not applied. The next focus
 * regain recomputes from the model and resends once, so an early failure
 * heals instead of leaving a stale icon until the count happens to move.
 * Ordinary refreshes do not resend a refused count that has not moved:
 * sends are synchronous and can block, so thread and signal bursts must
 * not each pay for the same refusal. Only a focus regain, the toggle, or
 * a genuinely changed count sends again. Every send is synchronous, so
 * no failure can arrive late and no sequencing between an older failure
 * and a newer success is needed.
 */
export function createBadgeWatcher(deps: BadgeWatcherDeps) {
  // The last count the platform accepted; null before the first send.
  let applied: number | null = null
  // The last count the platform refused; ordinary refreshes skip it.
  let attempted: number | null = null
  let unapplied = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const refresh = (force = false) => {
    const count = deps.enabled() ? badgeCount(deps.threads(), deps.signals()) : 0
    // Back at what the icon already shows: nothing is owed any more.
    if (count === applied) { unapplied = false; attempted = null; return }
    if (!force && count === attempted) return
    if (deps.apply(count)) { applied = count; unapplied = false; attempted = null }
    else { unapplied = true; attempted = count }
  }
  // State changes arrive in bursts (a busy agent's event stream); one
  // trailing recompute per burst is plenty for a badge.
  const schedule = () => {
    if (timer) return
    timer = setTimeout(() => { timer = null; refresh() }, 150)
  }
  const stops = [
    deps.subscribe(schedule),
    deps.subscribeEnabled(() => refresh(true)),
    deps.subscribeFocus(() => { if (unapplied) refresh(true) }),
  ]
  refresh()
  return {
    refresh: () => refresh(),
    stop() {
      for (const stop of stops) stop()
      if (timer) { clearTimeout(timer); timer = null }
      if (applied || unapplied) { applied = 0; unapplied = false; attempted = null; deps.apply(0) }
    },
  }
}

/**
 * Turn window-state events into focus regains. State events also fire on
 * move, occlusion, and appearance, so only a false to true edge counts:
 * without it, a permanently failing backend would resend on every move.
 * On an older addon with no state events this simply never fires.
 */
export function subscribeOnFocusRegain(
  isFocused: () => boolean,
  subscribeState: (listener: () => void) => () => void,
): (listener: () => void) => () => void {
  return (listener) => {
    let focused = isFocused()
    return subscribeState(() => {
      const next = isFocused()
      const regained = next && !focused
      focused = next
      if (regained) listener()
    })
  }
}

let watcher: ReturnType<typeof createBadgeWatcher> | null = null

/**
 * Follow the attention model onto the app icon. Called once by the app
 * shell, next to `startAgentToasts`. The focus subscription is required
 * and built by the caller, so this module stays out of the window import
 * graph. The supported guard keeps unsupported platforms silent: their
 * backend refuses every count, which would read as unapplied forever.
 */
export function startOsBadge(subscribeFocus: (listener: () => void) => () => void) {
  if (watcher || !osBadge.supported) return
  watcher = createBadgeWatcher({
    threads: () => getState().threads,
    signals: () => {
      const nav = getNav()
      return navAttentionSignals(nav)
    },
    enabled: osBadgeEnabled,
    apply: (count) => osBadge.set(count),
    subscribeFocus,
    subscribe: (listener) => {
      const stops = [subscribe(listener), subscribeNav(listener)]
      return () => { for (const stop of stops) stop() }
    },
    subscribeEnabled: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
  })
  // A dock badge outlives the process; quitting must not leave a stale count.
  process.on('exit', () => watcher?.stop())
}
