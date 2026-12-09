// Whether a task or note reference may call its target deleted. Live changes
// only arrive from the machine the phone is currently at, so an item created
// on another machine is missing from the local list until the next list read
// — missing alone does not mean deleted. A reference reads deleted only when
// a list read that started after the reference first rendered still lacks the
// item, or when the item carries an explicit deleted signal. Pure and free of
// React and native imports so it stays unit-testable; the stores own the
// reads and feed their start and finish in here.

export type RefFreshness = "live" | "pending" | "deleted";

interface MissingRef {
  /** List reads started when this reference first rendered missing. */
  seenAt: number;
  /** A read that started after `seenAt` finished without the item. */
  confirmed: boolean;
  /** A qualifying read is already on its way for this id. */
  awaiting: boolean;
  /** The last qualifying read failed; wait for another read instead of retrying in a loop. */
  blocked: boolean;
  /** The item was explicitly deleted (a deleted flag, a delete or purge signal). */
  explicit: boolean;
}

export interface RefTracker {
  readsStarted: number;
  missing: Map<string, MissingRef>;
}

export function createRefTracker(): RefTracker {
  return { readsStarted: 0, missing: new Map() };
}

/** A list read is starting; returns its sequence number for the finish calls. */
export function noteReadStarted(tracker: RefTracker): number {
  return ++tracker.readsStarted;
}

/**
 * A list read finished. Ids it brought back stop being missing; an id still
 * absent after a read that started after its reference first rendered is
 * confirmed gone. A read that started earlier proves nothing about a
 * reference rendered while it was already in flight.
 */
export function noteReadCompleted(
  tracker: RefTracker,
  readSeq: number,
  presentIds: ReadonlySet<string>,
) {
  for (const [id, ref] of tracker.missing) {
    if (presentIds.has(id)) {
      tracker.missing.delete(id);
    } else if (readSeq > ref.seenAt) {
      ref.confirmed = true;
      ref.awaiting = false;
      ref.blocked = false;
    }
  }
}

/** A list read failed: it confirms nothing, and its ids do not retry until another read runs. */
export function noteReadFailed(tracker: RefTracker, readSeq: number) {
  for (const ref of tracker.missing.values()) {
    if (ref.awaiting && readSeq > ref.seenAt) {
      ref.awaiting = false;
      ref.blocked = true;
    }
  }
}

/**
 * A reference rendered without its item. Reports how it should read now and
 * whether the store should start one fresh list read for it. Repeated calls
 * for the same id share that one read; a confirmed or explicitly deleted id
 * never asks again.
 */
export function noteMissingRef(
  tracker: RefTracker,
  id: string,
): { freshness: RefFreshness; shouldRefresh: boolean } {
  let ref = tracker.missing.get(id);
  if (!ref) {
    ref = {
      seenAt: tracker.readsStarted,
      confirmed: false,
      awaiting: false,
      blocked: false,
      explicit: false,
    };
    tracker.missing.set(id, ref);
  }
  if (ref.explicit || ref.confirmed)
    return { freshness: "deleted", shouldRefresh: false };
  return {
    freshness: "pending",
    shouldRefresh: !ref.awaiting && !ref.blocked,
  };
}

/** The store put a qualifying read on its way for this id; do not ask twice. */
export function noteRefreshQueued(tracker: RefTracker, id: string) {
  const ref = tracker.missing.get(id);
  if (ref) ref.awaiting = true;
}

/** No read could start (no connection yet): let a later render ask again. */
export function noteRefreshUnavailable(tracker: RefTracker, id: string) {
  const ref = tracker.missing.get(id);
  if (ref) ref.awaiting = false;
}

/** The item is back in the list: forget any missing or deleted record for it. */
export function noteRefPresent(tracker: RefTracker, id: string) {
  tracker.missing.delete(id);
}

/** The item carries an explicit deleted signal: deleted at once, no read needed. */
export function noteRefDeleted(tracker: RefTracker, id: string) {
  tracker.missing.set(id, {
    seenAt: tracker.readsStarted,
    confirmed: true,
    awaiting: false,
    blocked: false,
    explicit: true,
  });
}

/**
 * How a reference reads, without recording anything: live while its item is
 * in the list, deleted once confirmed or explicit, pending otherwise.
 * `explicitDeleted` is the item's own deleted flag when it is present.
 */
export function refFreshness(
  tracker: RefTracker,
  id: string,
  present: boolean,
  explicitDeleted = false,
): RefFreshness {
  if (explicitDeleted) return "deleted";
  if (present) return "live";
  const ref = tracker.missing.get(id);
  return ref && (ref.explicit || ref.confirmed) ? "deleted" : "pending";
}
