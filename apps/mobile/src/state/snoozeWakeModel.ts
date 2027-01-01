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
  const planned = new Set<string>();
  let next = seen;
  for (const thread of threads) {
    const wokeAt = thread.snooze_woke_at;
    if (!wokeAt) continue;
    // An unreadable wake time is no wake: reminding for it would also
    // persist the damaged value as the seen marker.
    const wokeMs = Date.parse(wokeAt);
    if (!Number.isFinite(wokeMs)) continue;
    const recorded = next[thread.id];
    if (recorded === wokeAt) continue;
    // A stale copy of the thread can carry an older wake than the one
    // already reminded about. Reminding again would also move the marker
    // backwards, so the newer wake would remind again after it.
    const recordedMs = recorded ? Date.parse(recorded) : NaN;
    if (Number.isFinite(recordedMs) && wokeMs <= recordedMs) continue;
    if (next === seen) next = { ...seen };
    next[thread.id] = wokeAt;
    // One reminder per thread per scan, even if the list carries it twice.
    if (planned.has(thread.id)) continue;
    planned.add(thread.id);
    wakes.push({ thread, open: isOpen(thread.id) });
  }
  return wakes.length ? { wakes, seen: next } : null;
}
