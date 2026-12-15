// The most-recently-used thread list behind the hold-to-preview switcher
// (#553, `threadSwitcher.ts`): every thread the reader opens moves to the
// front, so a tap bounces to the one before it and holding the modifier
// walks the rest. Pure list rules here; the store and keys live next door.
import { pendingBadge, type ThreadPending } from '../../../../packages/koko-client/src/threadAttention.ts'
import type { Thread, ThreadActivityState } from '../../../../packages/koko-client/src/types.ts'

/** One used thread. Ids are unique per machine only, so the machine rides along. */
export interface RecentThread {
  id: string
  machineId?: string
}

/** How many used threads the switcher remembers; the overlay shows the first ten. */
export const RECENT_THREAD_LIMIT = 20
export const RECENT_THREAD_ROWS = 10

const same = (a: RecentThread, b: RecentThread) => a.id === b.id && (a.machineId ?? '') === (b.machineId ?? '')

/** Move `entry` to the front (or add it there), dropping its older place. */
export function recordRecentThread(list: readonly RecentThread[], entry: RecentThread): RecentThread[] {
  if (list[0] && same(list[0], entry)) return list as RecentThread[]
  return [entry, ...list.filter((item) => !same(item, entry))].slice(0, RECENT_THREAD_LIMIT)
}

/**
 * The list a switcher session walks: the remembered order, with the thread on
 * screen first even when it was reached without being recorded (a restored
 * view, a split pane taking focus), and only threads that can still open.
 * `resolve` answers the live thread for an entry, or undefined when it was
 * closed since use; archived threads drop out the same way, so the switcher
 * never offers a dead end.
 */
export function switcherEntries(
  list: readonly RecentThread[],
  current: RecentThread | null,
  resolve: (entry: RecentThread) => Thread | undefined,
): RecentThread[] {
  const ordered = current ? recordRecentThread(list, current) : [...list]
  return ordered.filter((entry) => {
    const thread = resolve(entry)
    return !!thread && thread.status !== 'archived'
  }).slice(0, RECENT_THREAD_ROWS)
}

/** Where a fresh session highlights: the previous thread, or nothing when there is only the current one. */
export function initialHighlight(entries: readonly RecentThread[], hasCurrent: boolean): number {
  if (!entries.length) return -1
  return hasCurrent && entries.length > 1 ? 1 : hasCurrent ? -1 : 0
}

/** Step the highlight through the list, wrapping at both ends. */
export function stepHighlight(entries: readonly RecentThread[], index: number, delta: 1 | -1): number {
  if (!entries.length) return -1
  return (index + delta + entries.length) % entries.length
}

/**
 * The row's status word, matching the sidebar: its pending badge ("Needs
 * input", "Pending approval") when the thread waits on the reader, else the
 * state its glyph shows, spelled out.
 */
export function recentThreadStatus(
  thread: Pick<Thread, 'status'>,
  activity: ThreadActivityState | undefined,
  pending: ThreadPending | undefined,
): string {
  const badge = pendingBadge(thread.status, pending)
  if (badge) return badge
  if (thread.status === 'awaiting-approval') return 'Waiting'
  if (thread.status === 'running' || activity === 'working') return 'Working'
  if (thread.status === 'failed') return 'Failed'
  if (activity === 'monitoring') return 'Monitoring'
  return 'Done'
}
