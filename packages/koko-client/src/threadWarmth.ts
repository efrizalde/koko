// Keeping threads warm (#248): bounded prefetch of the first page for threads a
// reader is likely to open next, and a linger that keeps a closed thread's
// subscription and cursor alive for a while so reopening it costs nothing.

/** Rows from the top of the visible list that are prefetched. */
export const PREFETCH_TOP_ROWS = 6;
/** First pages fetched at once. */
export const PREFETCH_CONCURRENCY = 2;
/** Hover time before a row is prefetched (desktop). */
export const PREFETCH_HOVER_MS = 120;
/** How long a closed thread keeps its subscription and cursor. */
export const THREAD_LINGER_MS = 5 * 60 * 1000;
/** Running threads kept subscribed in the background (desktop), most recently viewed first. */
export const BACKGROUND_RUNNING_THREADS = 8;
/** Threads warmed after a launch or a return to the app: the ones most likely to be opened next. */
export const LIKELY_THREADS = 4;

interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface PrefetchQueueOptions {
  /** Fetch and keep one thread's first page. Errors are swallowed; the thread is retried on a later `want`. */
  run: (threadId: string) => Promise<unknown>;
  /** Threads that need no fetch (open, cached at their current `last_seq`, or on a machine that is offline). */
  skip?: (threadId: string) => boolean;
  limit?: number;
  concurrency?: number;
}

export interface PrefetchQueue {
  /** Replace the wish list with these threads, in priority order (only the first `limit` are kept). */
  want(threadIds: readonly string[]): void;
  /** Put one thread first (hover). */
  bump(threadId: string): void;
  /** Threads fetched by this queue. */
  readonly done: ReadonlySet<string>;
  /** Forget fetched threads (their data changed or was dropped). */
  invalidate(threadId?: string): void;
  dispose(): void;
}

export function createPrefetchQueue(options: PrefetchQueueOptions): PrefetchQueue {
  const limit = options.limit ?? PREFETCH_TOP_ROWS;
  const concurrency = options.concurrency ?? PREFETCH_CONCURRENCY;
  let queue: string[] = [];
  const inFlight = new Set<string>();
  const done = new Set<string>();
  // Invalidated while its fetch was running: that fetch read the old data,
  // so it must not mark the thread done when it lands.
  const stale = new Set<string>();
  // Wanted again while a stale fetch runs: fetched once more when it lands.
  const again = new Set<string>();
  let disposed = false;

  const eligible = (id: string) => !inFlight.has(id) && !done.has(id) && !options.skip?.(id);
  const pump = () => {
    while (!disposed && inFlight.size < concurrency && queue.length) {
      const id = queue.shift()!;
      if (!eligible(id)) continue;
      inFlight.add(id);
      void options
        .run(id)
        .then(
          () => {
            if (disposed) return;
            if (!stale.has(id)) done.add(id);
            else if (again.has(id)) queue = [id, ...queue.filter((queued) => queued !== id)].slice(0, limit);
          },
          () => {
            // A failed stale fetch still owes the one more fetch a want
            // during it asked for; the finally below clears the marks, so
            // that retry cannot loop. A plain failure waits for a later want.
            if (!disposed && stale.has(id) && again.has(id))
              queue = [id, ...queue.filter((queued) => queued !== id)].slice(0, limit);
          },
        )
        .finally(() => {
          inFlight.delete(id);
          stale.delete(id);
          again.delete(id);
          pump();
        });
    }
  };

  return {
    want(threadIds) {
      again.clear();
      for (const id of threadIds) if (stale.has(id)) again.add(id);
      queue = threadIds.filter(eligible).slice(0, limit);
      pump();
    },
    bump(threadId) {
      if (stale.has(threadId)) {
        again.add(threadId);
        return;
      }
      if (!eligible(threadId)) return;
      queue = [threadId, ...queue.filter((id) => id !== threadId)].slice(0, limit);
      pump();
    },
    done,
    invalidate(threadId) {
      if (threadId === undefined) {
        done.clear();
        for (const id of inFlight) stale.add(id);
      } else {
        done.delete(threadId);
        if (inFlight.has(threadId)) stale.add(threadId);
      }
    },
    dispose() {
      disposed = true;
      queue = [];
      again.clear();
    },
  };
}

export interface LingerOptions {
  /** Called when a released thread's linger ran out, or it was pushed out by `max`. */
  expire: (threadId: string) => void;
  lingerMs?: number;
  /** Released threads kept at once; the least recently released go first. */
  max?: number;
  timers?: Timers;
}

export interface Linger {
  /** The thread is open again: it no longer expires. Returns whether it was lingering. */
  hold(threadId: string): boolean;
  /** The thread was closed: expire it after the linger. */
  release(threadId: string): void;
  has(threadId: string): boolean;
  /** Expire everything now (disconnect, machine removed). */
  expireAll(): void;
}

export function createLinger(options: LingerOptions): Linger {
  const lingerMs = options.lingerMs ?? THREAD_LINGER_MS;
  const max = options.max ?? Number.POSITIVE_INFINITY;
  const timers = options.timers ?? defaultTimers;
  // Insertion order is release order.
  const lingering = new Map<string, unknown>();

  const expire = (threadId: string) => {
    const timer = lingering.get(threadId);
    if (!lingering.delete(threadId)) return;
    timers.clearTimeout(timer);
    options.expire(threadId);
  };

  return {
    hold(threadId) {
      const timer = lingering.get(threadId);
      if (!lingering.delete(threadId)) return false;
      timers.clearTimeout(timer);
      return true;
    },
    release(threadId) {
      const old = lingering.get(threadId);
      if (lingering.delete(threadId)) timers.clearTimeout(old);
      lingering.set(threadId, timers.setTimeout(() => expire(threadId), lingerMs));
      while (lingering.size > max) expire(lingering.keys().next().value as string);
    },
    has: (threadId) => lingering.has(threadId),
    expireAll() {
      for (const threadId of [...lingering.keys()]) expire(threadId);
    },
  };
}

/**
 * The running threads to keep subscribed in the background: the most recently
 * viewed first, at most `max`. `recent` is most recent first.
 */
export function backgroundThreads(recent: readonly string[], running: ReadonlySet<string>, max = BACKGROUND_RUNNING_THREADS): string[] {
  const out: string[] = [];
  for (const id of recent) {
    if (out.length >= max) break;
    if (running.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** The thread fields likely-thread selection reads. */
export interface LikelyThread {
  id: string;
  status?: string;
  parent_thread_id?: string | null;
  subagent?: unknown;
  delegation?: unknown;
}

export interface LikelyThreadsInput {
  /** Listed threads, most recently updated first: that order holds inside each tier. */
  threads: readonly LikelyThread[];
  /** Threads waiting on the reader (a request of their own, or of a delegated agent). */
  needsYou?: ReadonlySet<string>;
  /** Threads with work running. A thread in both sets counts as needs-you. */
  running?: ReadonlySet<string>;
  /** Threads a screen already shows: never warmed. */
  current?: ReadonlySet<string> | readonly string[];
  /** Threads whose machine is away: skipped, their saved copies stand until it returns. */
  away?: ReadonlySet<string> | readonly string[];
  /** The thread last opened this session, if any. */
  lastOpened?: string | null;
  /** Saved copies on the device, most recently used first. Used only when no last-opened thread could be added. */
  saved?: readonly string[];
  limit?: number;
}

/**
 * The threads to catch up ahead of a tap after a launch or a return to the
 * app, at most `limit` (four): needs-you first, then running, then the last
 * thread opened this session, else the most recently used saved copies.
 * Archived threads and children (a parent, a subagent record, or a delegation)
 * never qualify, and neither do current threads or threads on away machines.
 * A last-opened or saved thread that is not listed does not qualify either:
 * without its row there is no way to tell it from an archived or child thread.
 */
export function likelyThreads(input: LikelyThreadsInput): string[] {
  const limit = input.limit ?? LIKELY_THREADS;
  if (limit <= 0) return [];
  const current = new Set(input.current ?? []);
  const away = new Set(input.away ?? []);
  const byId = new Map<string, LikelyThread>();
  for (const thread of input.threads) if (!byId.has(thread.id)) byId.set(thread.id, thread);
  const eligible = (id: string) => {
    const thread = byId.get(id);
    return (
      !!thread &&
      thread.status !== "archived" &&
      !thread.parent_thread_id &&
      !thread.subagent &&
      !thread.delegation &&
      !current.has(id) &&
      !away.has(id)
    );
  };
  const out: string[] = [];
  const add = (id: string) => {
    if (out.length < limit && eligible(id) && !out.includes(id)) out.push(id);
  };
  for (const thread of input.threads) if (input.needsYou?.has(thread.id)) add(thread.id);
  for (const thread of input.threads) if (input.running?.has(thread.id)) add(thread.id);
  const beforeLast = out.length;
  if (input.lastOpened) add(input.lastOpened);
  // Saved copies stand in for a last-opened thread only: a cold launch has
  // none, and one already counted above, open now, archived, or away adds
  // nothing, so the most recently used copies fill the set instead.
  if (out.length === beforeLast) for (const id of input.saved ?? []) add(id);
  return out;
}
