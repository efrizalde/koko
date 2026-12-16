// Place-keeping for the archive Undo (#710): unarchiving restamps a thread's
// updated time, and the lists sort by that time, so a restored thread would
// jump to the top instead of returning to where it was. Until the thread next
// changes, this phone sorts it by the updated time it had before archiving.
// The first restamped time seen after Undo is remembered; any later change (a
// turn, a rename) ends the override and normal sorting resumes. Phone-local
// and session-scoped: other clients still sort by the restamped time.

/** One restored thread's place: sort by `sortAt` until its time moves past `restampedAt`. */
export type PlaceOverride = {
  /** The updated time the thread had before it was archived. */
  sortAt: string;
  /** The first restamped time seen after Undo; null while the restore is still in flight. */
  restampedAt: string | null;
};

export type PlaceOverrides = Readonly<Record<string, PlaceOverride>>;

/** The slice of a thread the model reads. */
export type PlacedThread = { id: string; status: string; updated_at: string };

const sameTime = (a: string, b: string) => {
  const at = Date.parse(a);
  const bt = Date.parse(b);
  return Number.isFinite(at) && Number.isFinite(bt) ? at === bt : a === b;
};

/** Remember that Undo is restoring `threadId`, which sat at `sortAt` before archiving. */
export function noteRestored(overrides: PlaceOverrides, threadId: string, sortAt: string): PlaceOverrides {
  if (!sortAt) return overrides;
  return { ...overrides, [threadId]: { sortAt, restampedAt: null } };
}

/** Drop any override for `threadId` (an explicit unarchive goes to the top, a failed Undo restores nothing). */
export function forgetPlace(overrides: PlaceOverrides, threadId: string): PlaceOverrides {
  if (!(threadId in overrides)) return overrides;
  const next = { ...overrides };
  delete next[threadId];
  return next;
}

/**
 * Fold the threads the phone currently holds into the overrides: the first
 * restamped time after Undo is remembered, a later change ends the override,
 * and a thread archived again is unaffected. An unchanged time (the computer
 * kept the place itself) is a no-op: the override's sort time already equals
 * the thread's, and the next change ends it. While the restore is in flight
 * the thread still reads archived, so only a thread archived again after its
 * restamp was seen drops the override. A thread the list does not hold yet
 * keeps its override. Returns `overrides` itself when nothing changed.
 */
export function reconcilePlaces(overrides: PlaceOverrides, threads: readonly PlacedThread[]): PlaceOverrides {
  let next: Record<string, PlaceOverride> | null = null;
  for (const [threadId, override] of Object.entries(overrides)) {
    const thread = threads.find((t) => t.id === threadId);
    if (!thread) continue;
    if (thread.status === "archived") {
      if (override.restampedAt !== null) {
        next ??= { ...overrides };
        delete next[threadId];
      }
    } else if (override.restampedAt === null) {
      next ??= { ...overrides };
      next[threadId] = { ...override, restampedAt: thread.updated_at };
    } else if (!sameTime(thread.updated_at, override.restampedAt)) {
      next ??= { ...overrides };
      delete next[threadId];
    }
  }
  return next ?? overrides;
}

/** The time lists sort `thread` by: its pre-archive place while an override holds, else its updated time. */
export function placeSortTime(overrides: PlaceOverrides, thread: PlacedThread): string {
  return overrides[thread.id]?.sortAt ?? thread.updated_at;
}

// ---- the session's overrides, shared by the archive actions and every list ----

let session: PlaceOverrides = {};

/** Undo is restoring `threadId`, which sat at `sortAt` before archiving. */
export function rememberRestoredPlace(threadId: string, sortAt: string) {
  session = noteRestored(session, threadId, sortAt);
}

/** Drop `threadId`'s override: an explicit unarchive, or an Undo that failed. */
export function forgetRestoredPlace(threadId: string) {
  session = forgetPlace(session, threadId);
}

/** Fold the held threads into the session overrides; lists call this before sorting. */
export function reconcileRestoredPlaces(threads: readonly PlacedThread[]) {
  session = reconcilePlaces(session, threads);
}

/** The time lists sort `thread` by this session (see `placeSortTime`). */
export function restoredSortTime(thread: PlacedThread): string {
  return placeSortTime(session, thread);
}
