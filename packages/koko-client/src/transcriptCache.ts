// A disk cache of opened transcripts (#248). A client draws the cached copy of a
// thread on its first frame and resumes the event stream from the cached
// `lastSeq`. The cache is storage-agnostic: GPUIX backs it with `bun:sqlite`,
// mobile with `expo-sqlite`, both through `sqliteTranscriptCacheStore`.
//
// Rules: a record holds one snapshot and the cursor it reflects, written only
// after an update fully applied (`schedule` reads both at write time); every
// record carries the client's schema version, and a mismatched or unreadable
// record is deleted and treated as a miss; the least recently used records go
// first past 64 threads or 64 MB; writes are behind (500 ms after the first
// change, then at most every 10 s per thread); removing a machine or unpairing
// wipes its records. Eviction only ever runs on a successfully read, validated
// index (#475): a failed or partial index read deletes nothing, keeps the
// known index untouched, and is retried on the next operation, with repeated
// failures visible through `indexHealth()` instead of silent repeated skips.
// Explicit forget/wipe/clear are the bounded manual reset and never depend on
// the index loading first.

type Awaitable<T> = T | Promise<T>;

export interface TranscriptCacheRow {
  machineId: string;
  threadId: string;
  /** The client's record schema; a different one is never read. */
  schema: number;
  /** The event sequence the snapshot reflects; the resume cursor. */
  lastSeq: number;
  /** Size of `body`, used for the byte bound. */
  bytes: number;
  /** Last read or write, in ms since the epoch; the LRU clock. */
  usedAt: number;
  /** The serialized snapshot. */
  body: string;
}

export type TranscriptCacheIndexRow = Pick<TranscriptCacheRow, "machineId" | "threadId" | "schema" | "bytes" | "usedAt">;

export interface TranscriptCacheStore {
  read(machineId: string, threadId: string): Awaitable<TranscriptCacheRow | null | undefined>;
  write(row: TranscriptCacheRow): Awaitable<void>;
  touch(machineId: string, threadId: string, usedAt: number): Awaitable<void>;
  remove(machineId: string, threadId: string): Awaitable<void>;
  removeMachine(machineId: string): Awaitable<void>;
  clear(): Awaitable<void>;
  /** Every record's key, size and LRU clock, without bodies. */
  index(): Awaitable<TranscriptCacheIndexRow[]>;
}

export interface TranscriptCacheLimits {
  maxEntries: number;
  maxBytes: number;
  /** Optional record TTL in ms since `usedAt`; expired rows are deleted and missed on load. */
  ttlMs?: number;
}

export const TRANSCRIPT_CACHE_LIMITS: TranscriptCacheLimits = {
  maxEntries: 64,
  maxBytes: 64 * 1024 * 1024,
};

export interface TranscriptCacheTiming {
  /** Delay of a thread's first write after its first change. */
  firstDelayMs: number;
  /** Minimum time between two writes of the same thread. */
  intervalMs: number;
}

export const TRANSCRIPT_CACHE_TIMING: TranscriptCacheTiming = { firstDelayMs: 500, intervalMs: 10_000 };

export interface CachedTranscript<T> {
  lastSeq: number;
  data: T;
}

interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface TranscriptCacheOptions<T> {
  /** The client's record schema version. Bump it whenever `T` changes shape. */
  schema: number;
  /** Privacy toggle: when false, loads return undefined and writes are skipped. */
  enabled?: boolean;
  limits?: Partial<TranscriptCacheLimits>;
  timing?: Partial<TranscriptCacheTiming>;
  /** Rejects a parsed body that is not a usable `T`; the record is then deleted. */
  validate?: (data: unknown) => data is T;
  now?: () => number;
  timers?: Timers;
  /** Storage failures never throw into the caller; they are reported here. */
  onError?: (error: unknown) => void;
}

type Read<T> = () => CachedTranscript<T> | undefined;

interface Pending<T> {
  read: Read<T>;
  timer: unknown;
}

const keyOf = (machineId: string, threadId: string) => `${machineId}\u0000${threadId}`;
const MAX_HOT_ENTRIES = 16;
/** Consecutive index failures at which the failure counts as persistent, not transient. */
export const INDEX_FAILURE_PERSISTENT_AFTER = 3;

export interface CacheIndexHealth {
  /** Consecutive failed index reads since the last successful one. */
  failures: number;
  /** True once failures reach `INDEX_FAILURE_PERSISTENT_AFTER`: diagnosable, not a silent skip. */
  persistent: boolean;
  /** Whether a validated index has ever been loaded by this instance. */
  loaded: boolean;
  /** Message of the most recent index failure, when one is outstanding. */
  lastError?: string;
}

/**
 * Validate one index read whole, or reject it whole (#475). A partial or
 * corrupt row (a non-finite size or clock, a missing key, a duplicate) must
 * never reach eviction: a NaN byte total makes every bound comparison false
 * and would evict every record but the newest. Throwing keeps the previous
 * index and every record; the next operation retries the read.
 */
function validatedIndex(rows: readonly TranscriptCacheIndexRow[]): Map<string, TranscriptCacheIndexRow> {
  if (!Array.isArray(rows)) throw new Error("Transcript cache index read did not return rows");
  const map = new Map<string, TranscriptCacheIndexRow>();
  for (const row of rows) {
    if (
      !row ||
      typeof row.machineId !== "string" || !row.machineId ||
      typeof row.threadId !== "string" || !row.threadId ||
      !Number.isFinite(row.schema) ||
      !Number.isFinite(row.bytes) || row.bytes < 0 ||
      !Number.isFinite(row.usedAt) || row.usedAt < 0
    ) {
      throw new Error("Transcript cache index read returned a partial or corrupt row");
    }
    const key = keyOf(row.machineId, row.threadId);
    if (map.has(key)) throw new Error("Transcript cache index read returned a duplicate row");
    map.set(key, { ...row });
  }
  return map;
}

interface HotEntry<T> {
  lastSeq: number;
  data: T;
  usedAt: number;
}

export class TranscriptCache<T> {
  private readonly store: TranscriptCacheStore;
  private readonly schema: number;
  private enabled: boolean;
  private readonly limits: TranscriptCacheLimits;
  private readonly timing: TranscriptCacheTiming;
  private readonly validate: ((data: unknown) => data is T) | undefined;
  private readonly now: () => number;
  private readonly timers: Timers;
  private readonly onError: (error: unknown) => void;
  /** Known records without bodies, loaded once from the store. */
  private index: Map<string, TranscriptCacheIndexRow> | undefined;
  private indexLoad: Promise<Map<string, TranscriptCacheIndexRow>> | undefined;
  private indexFailures = 0;
  private lastIndexError: string | undefined;
  private readonly pending = new Map<string, Pending<T>>();
  private readonly lastWrite = new Map<string, number>();
  private readonly hot = new Map<string, HotEntry<T>>();
  /** Store operations run one at a time, in order. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(store: TranscriptCacheStore, options: TranscriptCacheOptions<T>) {
    this.store = store;
    this.schema = options.schema;
    this.enabled = options.enabled ?? true;
    this.limits = { ...TRANSCRIPT_CACHE_LIMITS, ...options.limits };
    this.timing = { ...TRANSCRIPT_CACHE_TIMING, ...options.timing };
    this.validate = options.validate;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? {
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.onError = options.onError ?? (() => {});
  }

  /** Enable or disable persistence; disabling cancels any scheduled writes. */
  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) {
      this.hot.clear();
      for (const key of [...this.pending.keys()]) this.cancel(key);
    }
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setTtlMs(ttlMs: number | undefined): Promise<void> {
    this.limits.ttlMs = ttlMs;
    return this.serial(() => this.evict(""), undefined);
  }

  setLimits(limits: Partial<TranscriptCacheLimits>): Promise<void> {
    if (limits.maxEntries !== undefined) this.limits.maxEntries = limits.maxEntries;
    if (limits.maxBytes !== undefined) this.limits.maxBytes = limits.maxBytes;
    if ("ttlMs" in limits) this.limits.ttlMs = limits.ttlMs;
    return this.serial(() => this.evict(""), undefined);
  }

  /** The cached copy of a thread, or nothing. Never throws. */
  load(machineId: string, threadId: string): Promise<CachedTranscript<T> | undefined> {
    if (!this.enabled) return Promise.resolve(undefined);
    const key = keyOf(machineId, threadId);
    if (!this.pending.has(key)) {
      const mem = this.hot.get(key);
      if (mem) {
        const ttlMs = this.limits.ttlMs;
        const now = this.now();
        if (ttlMs !== undefined && ttlMs >= 0 && now - mem.usedAt > ttlMs) {
          this.hot.delete(key);
        } else {
          // A hot copy is served only while its record still exists under this
          // schema: another cache instance over the same store may have wiped
          // or schema-rejected it, and a wiped record must stay wiped. The
          // fresh index (keys and clocks, no bodies) is the cheap witness;
          // the body itself is never re-read or re-parsed on a hot hit.
          return this.serial(async () => {
            if (!this.enabled) return undefined;
            // A failed or partial fresh read keeps the known index and the
            // hot copy; it must not read as "every record is gone" (#475).
            const fresh = await this.readIndex();
            this.index = fresh;
            const row = fresh.get(key);
            if (!row || row.schema !== this.schema) {
              this.hot.delete(key);
              return this.loadFromStore(key, machineId, threadId);
            }
            this.rememberHot(key, { lastSeq: mem.lastSeq, data: mem.data, usedAt: now });
            row.usedAt = now;
            await this.store.touch(machineId, threadId, now);
            return { lastSeq: mem.lastSeq, data: mem.data };
          }, undefined);
        }
      }
    }
    return this.serial(() => this.loadFromStore(key, machineId, threadId), undefined);
  }

  /** The disk path of `load`: read, validate, and remember. Runs inside `serial`. */
  private async loadFromStore(key: string, machineId: string, threadId: string): Promise<CachedTranscript<T> | undefined> {
    if (!this.enabled) return undefined;
    const index = await this.loadIndex();
    const row = await this.store.read(machineId, threadId);
    if (!row) {
      this.hot.delete(key);
      index.delete(key);
      return undefined;
    }
    const ttlMs = this.limits.ttlMs;
    const now = this.now();
    if (ttlMs !== undefined && ttlMs >= 0 && now - row.usedAt > ttlMs) {
      this.hot.delete(key);
      index.delete(key);
      await this.store.remove(machineId, threadId);
      return undefined;
    }
    const data = this.decode(row);
    if (data === undefined) {
      this.hot.delete(key);
      index.delete(key);
      await this.store.remove(machineId, threadId);
      return undefined;
    }
    index.set(key, { machineId, threadId, schema: row.schema, bytes: row.bytes, usedAt: now });
    this.rememberHot(key, { lastSeq: row.lastSeq, data, usedAt: now });
    await this.store.touch(machineId, threadId, now);
    return { lastSeq: row.lastSeq, data };
  }

  /** Whether a record exists, from the index only (no body read). */
  async has(machineId: string, threadId: string): Promise<boolean> {
    if (!this.enabled) return false;
    const index = await this.serial(() => this.loadIndex(), new Map());
    if (!this.enabled) return false;
    const row = index.get(keyOf(machineId, threadId));
    if (!row) return false;
    const ttlMs = this.limits.ttlMs;
    return ttlMs === undefined || ttlMs < 0 || this.now() - row.usedAt <= ttlMs;
  }

  /**
   * Save this thread behind: `read` is called at write time and must return the
   * snapshot and the cursor it reflects together, or nothing to skip the write.
   * Call it only after an update fully applied.
   */
  schedule(machineId: string, threadId: string, read: Read<T>): void {
    if (!this.enabled) return;
    const key = keyOf(machineId, threadId);
    const existing = this.pending.get(key);
    if (existing) {
      existing.read = read;
      return;
    }
    const last = this.lastWrite.get(key);
    const now = this.now();
    const delay =
      last === undefined
        ? this.timing.firstDelayMs
        : Math.max(this.timing.firstDelayMs, last + this.timing.intervalMs - now);
    const entry: Pending<T> = { read, timer: undefined };
    entry.timer = this.timers.setTimeout(() => void this.writePending(machineId, threadId), delay);
    this.pending.set(key, entry);
  }

  /** Write every scheduled save now (app going to the background, window closing). */
  async flush(): Promise<void> {
    const keys = [...this.pending.values()];
    for (const entry of keys) this.timers.clearTimeout(entry.timer);
    const writes = [...this.pending.keys()].map((key) => {
      const [machineId, threadId] = key.split("\u0000") as [string, string];
      return this.writePending(machineId, threadId);
    });
    await Promise.all(writes);
    await this.queue;
  }

  /**
   * Index-read health for diagnostics (#475): transient failures retry on the
   * next operation and delete nothing; a persistent failure is visible here
   * (and through `onError`) instead of silently skipping eviction forever.
   * `clear()` stays available as the bounded manual reset.
   */
  indexHealth(): CacheIndexHealth {
    return {
      failures: this.indexFailures,
      persistent: this.indexFailures >= INDEX_FAILURE_PERSISTENT_AFTER,
      loaded: this.index !== undefined,
      ...(this.lastIndexError !== undefined ? { lastError: this.lastIndexError } : {}),
    };
  }

  /** Drop one thread's record (deleted or archived thread). Explicit: never blocked by a failed index read. */
  forget(machineId: string, threadId: string): Promise<void> {
    const key = keyOf(machineId, threadId);
    this.hot.delete(key);
    this.cancel(key);
    return this.serial(async () => {
      this.index?.delete(key);
      await this.store.remove(machineId, threadId);
    }, undefined);
  }

  /** Remove everything cached for a machine that left the network. Explicit: never blocked by a failed index read. */
  wipeMachine(machineId: string): Promise<void> {
    const prefix = `${machineId}\u0000`;
    for (const key of [...this.hot.keys()]) if (key.startsWith(prefix)) this.hot.delete(key);
    for (const key of [...this.pending.keys()]) if (key.startsWith(prefix)) this.cancel(key);
    return this.serial(async () => {
      if (this.index) for (const [key, row] of this.index) if (row.machineId === machineId) this.index.delete(key);
      await this.store.removeMachine(machineId);
    }, undefined);
  }

  /** Remove everything (unpaired). The bounded manual reset: works even when the index cannot be read. */
  clear(): Promise<void> {
    this.hot.clear();
    for (const key of [...this.pending.keys()]) this.cancel(key);
    return this.serial(async () => {
      await this.store.clear();
      this.index = new Map();
      this.indexLoad = undefined;
      this.indexFailures = 0;
      this.lastIndexError = undefined;
    }, undefined);
  }

  /**
   * Saved copies, most recently used first, from the index only (no bodies
   * read): which threads a launch is most likely to reopen. Records of
   * another schema and expired ones are left out, as `load` would miss them.
   */
  async recent(limit?: number): Promise<TranscriptCacheIndexRow[]> {
    if (!this.enabled) return [];
    const index = await this.serial(() => this.loadIndex(), new Map<string, TranscriptCacheIndexRow>());
    if (!this.enabled) return [];
    const ttlMs = this.limits.ttlMs;
    const now = this.now();
    const rows = [...index.values()]
      .filter((row) => row.schema === this.schema && (ttlMs === undefined || ttlMs < 0 || now - row.usedAt <= ttlMs))
      .sort((a, b) => b.usedAt - a.usedAt)
      .map((row) => ({ ...row }));
    return limit === undefined ? rows : rows.slice(0, Math.max(0, limit));
  }

  /** Records and bytes held, for diagnostics and tests. */
  async stats(): Promise<{ entries: number; bytes: number }> {
    const index = await this.serial(() => this.loadIndex(), new Map());
    let bytes = 0;
    for (const row of index.values()) bytes += row.bytes;
    return { entries: index.size, bytes };
  }

  private cancel(key: string) {
    const entry = this.pending.get(key);
    if (entry) this.timers.clearTimeout(entry.timer);
    this.pending.delete(key);
  }

  private writePending(machineId: string, threadId: string): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const key = keyOf(machineId, threadId);
    const entry = this.pending.get(key);
    if (!entry) return Promise.resolve();
    this.pending.delete(key);
    let snapshot: CachedTranscript<T> | undefined;
    try {
      snapshot = entry.read();
    } catch (error) {
      this.onError(error);
      return Promise.resolve();
    }
    if (!snapshot) return Promise.resolve();
    let body: string;
    try {
      body = JSON.stringify(snapshot.data);
    } catch (error) {
      this.onError(error);
      return Promise.resolve();
    }
    const usedAt = this.now();
    this.lastWrite.set(key, usedAt);
    const row: TranscriptCacheRow = {
      machineId,
      threadId,
      schema: this.schema,
      lastSeq: snapshot.lastSeq,
      bytes: body.length,
      usedAt,
      body,
    };
    return this.serial(async () => {
      if (!this.enabled) return;
      const index = await this.loadIndex();
      // One record larger than the whole budget is never kept.
      if (row.bytes > this.limits.maxBytes) {
        this.hot.delete(key);
        if (index.delete(key)) await this.store.remove(machineId, threadId);
        return;
      }
      await this.store.write(row);
      index.set(key, { machineId, threadId, schema: row.schema, bytes: row.bytes, usedAt });
      this.rememberHot(key, { lastSeq: snapshot.lastSeq, data: snapshot.data, usedAt });
      await this.evict(key);
    }, undefined);
  }

  private rememberHot(key: string, entry: HotEntry<T>) {
    this.hot.delete(key);
    this.hot.set(key, entry);
    if (this.hot.size > MAX_HOT_ENTRIES) {
      const oldest = this.hot.keys().next().value;
      if (oldest !== undefined) this.hot.delete(oldest);
    }
  }

  private async evict(keep: string) {
    // Eviction runs only on a successfully read, validated index (#475); a
    // failed read throws into `serial`, which deletes nothing and retries on
    // the next operation. Non-finite limits would make every bound check
    // false and evict everything, so they skip eviction instead.
    if (!Number.isFinite(this.limits.maxEntries) || !Number.isFinite(this.limits.maxBytes)) return;
    const index = await this.loadIndex();
    const ttlMs = this.limits.ttlMs;
    if (ttlMs !== undefined && ttlMs >= 0) {
      const now = this.now();
      for (const [key, row] of [...index.entries()]) {
        if (key === keep) continue;
        if (now - row.usedAt > ttlMs) {
          this.hot.delete(key);
          index.delete(key);
          await this.store.remove(row.machineId, row.threadId);
        }
      }
    }
    let bytes = 0;
    for (const row of index.values()) bytes += row.bytes;
    if (index.size <= this.limits.maxEntries && bytes <= this.limits.maxBytes) return;
    const oldestFirst = [...index.entries()].sort((a, b) => a[1].usedAt - b[1].usedAt);
    for (const [key, row] of oldestFirst) {
      if (index.size <= this.limits.maxEntries && bytes <= this.limits.maxBytes) break;
      if (key === keep) continue;
      this.hot.delete(key);
      index.delete(key);
      bytes -= row.bytes;
      await this.store.remove(row.machineId, row.threadId);
    }
  }

  private decode(row: TranscriptCacheRow): T | undefined {
    if (row.schema !== this.schema || typeof row.body !== "string" || !Number.isFinite(row.lastSeq)) return undefined;
    try {
      const data: unknown = JSON.parse(row.body);
      if (data === null || data === undefined) return undefined;
      if (this.validate && !this.validate(data)) return undefined;
      return data as T;
    } catch {
      return undefined;
    }
  }

  /** One validated index read; failure is counted for `indexHealth()` and rethrown to `serial`. */
  private async readIndex(): Promise<Map<string, TranscriptCacheIndexRow>> {
    try {
      const map = validatedIndex(await this.store.index());
      this.indexFailures = 0;
      this.lastIndexError = undefined;
      return map;
    } catch (error) {
      this.indexFailures++;
      this.lastIndexError = error instanceof Error ? error.message : String(error);
      throw error;
    }
  }

  private loadIndex(): Promise<Map<string, TranscriptCacheIndexRow>> {
    if (this.index) return Promise.resolve(this.index);
    this.indexLoad ??= (async () => {
      const map = await this.readIndex();
      this.index = map;
      return map;
    })();
    return this.indexLoad;
  }

  private serial<R>(task: () => Promise<R>, fallback: R): Promise<R> {
    const run = this.queue.then(task).catch((error: unknown) => {
      this.onError(error);
      // A failed index load is retried on the next operation.
      if (!this.index) this.indexLoad = undefined;
      return fallback;
    });
    this.queue = run;
    return run;
  }
}

/** The minimal SQLite surface both clients have: bun:sqlite and expo-sqlite adapt to it in a few lines. */
export interface SqlDatabase {
  run(sql: string, params: readonly (string | number)[]): Awaitable<unknown>;
  get<R>(sql: string, params: readonly (string | number)[]): Awaitable<R | null | undefined>;
  all<R>(sql: string, params: readonly (string | number)[]): Awaitable<R[]>;
}

export const TRANSCRIPT_CACHE_TABLE = `CREATE TABLE IF NOT EXISTS transcript_cache (
  machine_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  schema INTEGER NOT NULL,
  last_seq INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  used_at INTEGER NOT NULL,
  body TEXT NOT NULL,
  PRIMARY KEY (machine_id, thread_id)
)`;

interface SqlRow {
  machine_id: string;
  thread_id: string;
  schema: number;
  last_seq: number;
  bytes: number;
  used_at: number;
  body: string;
}

/** A `TranscriptCacheStore` over one SQLite table. Enables `PRAGMA secure_delete = ON` and physically reclaims pages with `VACUUM` on clear. */
export function sqliteTranscriptCacheStore(db: SqlDatabase): TranscriptCacheStore & { ensure(): Awaitable<unknown> } {
  return {
    ensure: async () => {
      await db.run(TRANSCRIPT_CACHE_TABLE, []);
      await db.run("PRAGMA secure_delete = ON", []);
    },
    async read(machineId, threadId) {
      const row = await db.get<SqlRow>(
        "SELECT machine_id, thread_id, schema, last_seq, bytes, used_at, body FROM transcript_cache WHERE machine_id = ? AND thread_id = ?",
        [machineId, threadId],
      );
      if (!row) return undefined;
      return {
        machineId: row.machine_id,
        threadId: row.thread_id,
        schema: Number(row.schema),
        lastSeq: Number(row.last_seq),
        bytes: Number(row.bytes),
        usedAt: Number(row.used_at),
        body: row.body,
      };
    },
    async write(row) {
      await db.run(
        "INSERT OR REPLACE INTO transcript_cache (machine_id, thread_id, schema, last_seq, bytes, used_at, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [row.machineId, row.threadId, row.schema, row.lastSeq, row.bytes, row.usedAt, row.body],
      );
    },
    async touch(machineId, threadId, usedAt) {
      await db.run("UPDATE transcript_cache SET used_at = ? WHERE machine_id = ? AND thread_id = ?", [usedAt, machineId, threadId]);
    },
    async remove(machineId, threadId) {
      await db.run("DELETE FROM transcript_cache WHERE machine_id = ? AND thread_id = ?", [machineId, threadId]);
    },
    async removeMachine(machineId) {
      await db.run("DELETE FROM transcript_cache WHERE machine_id = ?", [machineId]);
    },
    async clear() {
      await db.run("DELETE FROM transcript_cache", []);
      await db.run("VACUUM", []);
      await db.run("PRAGMA wal_checkpoint(TRUNCATE)", []);
    },
    async index() {
      const rows = await db.all<Pick<SqlRow, "machine_id" | "thread_id" | "schema" | "bytes" | "used_at">>(
        "SELECT machine_id, thread_id, schema, bytes, used_at FROM transcript_cache",
        [],
      );
      return rows.map((row) => ({
        machineId: row.machine_id,
        threadId: row.thread_id,
        schema: Number(row.schema),
        bytes: Number(row.bytes),
        usedAt: Number(row.used_at),
      }));
    },
  };
}

/** An in-memory store, for tests and for clients without disk access. */
export function memoryTranscriptCacheStore(): TranscriptCacheStore & { rows: Map<string, TranscriptCacheRow> } {
  const rows = new Map<string, TranscriptCacheRow>();
  return {
    rows,
    read: (machineId, threadId) => rows.get(keyOf(machineId, threadId)),
    write: (row) => void rows.set(keyOf(row.machineId, row.threadId), { ...row }),
    touch: (machineId, threadId, usedAt) => {
      const row = rows.get(keyOf(machineId, threadId));
      if (row) row.usedAt = usedAt;
    },
    remove: (machineId, threadId) => void rows.delete(keyOf(machineId, threadId)),
    removeMachine: (machineId) => {
      for (const [key, row] of rows) if (row.machineId === machineId) rows.delete(key);
    },
    clear: () => rows.clear(),
    index: () => [...rows.values()].map(({ machineId, threadId, schema, bytes, usedAt }) => ({ machineId, threadId, schema, bytes, usedAt })),
  };
}
