// Ordering for overlapping Git status refreshes of one repository (#1072).
//
// Refreshes are ordered by their latest successful commit, not by when they
// started: an earlier refresh that succeeds still commits (cache write plus
// subscriber publish) when a newer refresh merely started, failed, or is
// still pending, and a newer refresh that later succeeds overwrites it. An
// earlier refresh that finishes after a newer one already committed is
// skipped, so stale status never overwrites fresher status.
//
// The Git work (`fetch`) runs outside any serialization. Only the commit is
// serialized per repository, and a commit runs to completion synchronously
// once it starts, so the local and remote halves of one snapshot are applied
// together and never interleave with another refresh or stop half-applied
// when the caller goes away mid-commit.
//
// Bookkeeping is bounded, but an entry with a refresh in flight (or a live
// subscriber) is never evicted: evicting it would lose the ordering state
// the in-flight refresh needs to commit.

export type GitStatusRefreshResult<T> =
  | {
      /** What this refresh fetched, whether or not it committed. */
      value: T;
      /** Whether this refresh became the shared, published status. */
      committed: boolean;
      /** This refresh's place in the repository's start order. */
      sequence: number;
    }
  | {
      /** Why the fetch failed; a failed refresh commits nothing. */
      error: unknown;
      committed: false;
      sequence: number;
    };

interface Entry<T> {
  /** Refreshes started for this repository; each takes the next number. */
  started: number;
  /** The highest refresh number that has committed; 0 before any commit. */
  committed: number;
  inFlight: number;
  /** The latest committed snapshot, for a surface mounting after the fact. */
  value: T | undefined;
  subscribers: Set<(value: T) => void>;
  /** Tail of the per-repository commit queue. */
  queue: Promise<void>;
}

const DEFAULT_LIMIT = 100;

export class GitStatusRefreshes {
  private readonly entries = new Map<string, Entry<unknown>>();
  private readonly limit: number;

  constructor(limit = DEFAULT_LIMIT) {
    this.limit = Math.max(1, limit);
  }

  /** The latest committed snapshot for `key`, if any refresh has committed. */
  cached<T>(key: string): T | undefined {
    return this.entries.get(key)?.value as T | undefined;
  }

  /**
   * The highest refresh number that has committed for `key`. A caller whose
   * refresh failed compares its own sequence: a higher committed sequence
   * means a newer refresh already landed, so the failure is not news.
   */
  committedSequence(key: string): number {
    return this.entries.get(key)?.committed ?? 0;
  }

  /** Hear every commit for `key` until the returned unsubscribe runs. */
  subscribe<T>(key: string, listener: (value: T) => void): () => void {
    const entry = this.entry<T>(key);
    entry.subscribers.add(listener);
    this.trim();
    return () => {
      entry.subscribers.delete(listener);
      this.trim();
    };
  }

  /**
   * Run one refresh for `key`: `fetch` does the Git work, then `commit`
   * applies the snapshot (both halves, synchronously) if no newer refresh
   * has committed first. A failed `fetch` commits nothing and resolves with
   * its error, so an earlier refresh still in flight can commit after it.
   * The fetched value is returned to the caller either way.
   */
  async refresh<T>(
    key: string,
    fetch: () => Promise<T>,
    commit: (value: T) => void,
  ): Promise<GitStatusRefreshResult<T>> {
    const entry = this.entry<T>(key);
    const sequence = ++entry.started;
    entry.inFlight += 1;
    this.trim();
    try {
      let value: T;
      try {
        value = await fetch();
      } catch (error) {
        return { error, committed: false as const, sequence };
      }
      let committed = false;
      const apply = () => {
        if (sequence <= entry.committed) return;
        // Synchronous from here: the whole snapshot lands or, if `commit`
        // throws before applying, none of it is recorded as committed.
        commit(value);
        entry.committed = sequence;
        entry.value = value;
        committed = true;
        for (const listener of [...entry.subscribers]) listener(value);
      };
      // Serialize commits per repository; a failed commit must not wedge
      // the queue for the refreshes behind it.
      entry.queue = entry.queue.then(apply, apply);
      await entry.queue;
      return { value, committed, sequence };
    } finally {
      entry.inFlight -= 1;
      this.trim();
    }
  }

  private entry<T>(key: string): Entry<T> {
    let entry = this.entries.get(key) as Entry<T> | undefined;
    if (!entry) {
      entry = { started: 0, committed: 0, inFlight: 0, value: undefined, subscribers: new Set(), queue: Promise.resolve() };
      this.entries.set(key, entry as Entry<unknown>);
    } else {
      // Least recently used first when trimming: move the touched entry last.
      this.entries.delete(key);
      this.entries.set(key, entry as Entry<unknown>);
    }
    return entry;
  }

  /** Evict oldest idle entries past the bound; in-flight work is protected. */
  private trim() {
    if (this.entries.size <= this.limit) return;
    for (const [key, entry] of this.entries) {
      if (this.entries.size <= this.limit) break;
      if (entry.inFlight === 0 && entry.subscribers.size === 0) this.entries.delete(key);
    }
  }
}

/** The shared ordering state every client surface refreshes through. */
export const gitStatusRefreshes = new GitStatusRefreshes();
