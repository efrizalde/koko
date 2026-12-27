// Snooze deadline wakes (`snooze_woke_at`): the thread list is the only input, so follow the
// listed thread array instead of rescanning every thread on each global state publication
// (streaming text and tool updates publish state without replacing the list).
import type { Thread } from '../../../../packages/koko-client/src/types.ts'

export interface SnoozeWakeDeps {
  threads: () => readonly Thread[]
  subscribe: (listener: () => void) => () => void
  /** Handles one thread carrying a deadline wake marker; deduplicates its own reminder. */
  noteWake: (thread: Thread) => void
}

/**
 * Call `noteWake` for every listed thread carrying a deadline wake marker.
 * Scans immediately and then only when the listed thread array changes; a
 * reconnect starts a fresh watch and scans the current list again.
 */
export function followSnoozeWakes(deps: SnoozeWakeDeps): () => void {
  let scanned: readonly Thread[] | undefined
  const scan = () => {
    const threads = deps.threads()
    if (threads === scanned) return
    scanned = threads
    for (const thread of threads) if (thread.snooze_woke_at) deps.noteWake(thread)
  }
  scan()
  return deps.subscribe(scan)
}

/** The system notification for one deadline wake, or null when none posts.
 * The in-app toast already covers a focused window, and a thread from another
 * machine keeps its toast and unread mark only: a click here could not open
 * it on its own machine. The id carries the wake marker, so one snooze posts
 * at most once and a later snooze of the same thread posts again. */
export function snoozeWakeOsNotice(
  thread: Thread & { machineId?: string },
  windowFocused: boolean,
): { id: string; title: string; body: string; group: string } | null {
  if (!thread.snooze_woke_at || windowFocused || thread.machineId) return null
  return {
    id: `snooze-woke:${thread.id}:${thread.snooze_woke_at}`,
    title: thread.title || 'Untitled',
    body: 'Snooze ended',
    group: thread.id,
  }
}
