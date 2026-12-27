// Deadline snooze wakes on mobile (#47), the desktop rule in
// `apps/gpuix/src/nav/live.ts`: a listed thread carrying `snooze_woke_at`
// resurfaces as unread with one reminder per snooze. The seen marker is
// persisted per computer in list prefs, so restarts and list reads do not
// remind again. The thread already on screen records the wake quietly.

export type SnoozeWakeThread = {
  id: string;
  title: string;
  snooze_woke_at?: string | null;
};

export type SnoozeWake = {
  thread: SnoozeWakeThread;
  /** On screen now: no unread mark, no toast. */
  open: boolean;
};

/**
 * The wakes in `threads` not yet in `seen`, plus the next seen record.
 * Returns null when every wake was already reminded about.
 */
export function planSnoozeWakes(
  threads: readonly SnoozeWakeThread[],
  seen: Record<string, string>,
  isOpen: (id: string) => boolean,
): { wakes: SnoozeWake[]; seen: Record<string, string> } | null {
  const wakes: SnoozeWake[] = [];
  let next = seen;
  for (const thread of threads) {
    if (!thread.snooze_woke_at || next[thread.id] === thread.snooze_woke_at) continue;
    if (next === seen) next = { ...seen };
    next[thread.id] = thread.snooze_woke_at;
    wakes.push({ thread, open: isOpen(thread.id) });
  }
  return wakes.length ? { wakes, seen: next } : null;
}
