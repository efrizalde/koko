// Negative cache for permanently missing remote resources (#479): a deleted
// working directory or pruned media file answers the same way on every
// history render, window focus and reconnect until it is restored, so a
// confirmed permanent miss is remembered for one short bounded window
// instead of re-probed. Hits never extend the window, so a restored
// resource is picked up on the first access after it expires, and an
// explicit user action (opening the file, pressing Retry) bypasses it.
//
// Only confirmed permanent misses belong here: a directory listing that
// answers not-found or permission-denied, and a media fetch that answers
// 404/410 or 403. Transient failures (timeouts, channel errors, a single
// missing file inside a live directory, 401 while a token refreshes) are
// never recorded and keep their normal retry behaviour; callers only
// record the classes `permanentMissKind` names, from directory-level and
// media-level probes.
import { problemOf } from "./problem.ts";

/** How long a permanent miss is served from the cache: short enough that a restored folder or file reappears promptly. */
export const NEGATIVE_CACHE_TTL_MS = 60_000;
/** The most misses remembered at once; the oldest go first. */
export const NEGATIVE_CACHE_MAX_ENTRIES = 256;

export type PermanentMissKind = "not_found" | "permission";

export interface NegativeEntry {
  kind: PermanentMissKind;
  /** When the window ends (ms epoch). A hit never moves this. */
  expiresAt: number;
}

/** A probe's account generation, captured before the request so a late reply from a previous account cannot refill the cache. */
export interface NegativeProbe {
  account: string;
  generation: number;
}

/**
 * The permanent-miss class of a failure, or null when it is transient and
 * must keep retrying: an HTTP status (404/410 gone, 403 denied; 401 is a
 * token still refreshing), a daemon problem kind, or an error carrying a
 * `status`. Everything else (timeouts, offline, internal) is transient.
 */
export function permanentMissKind(failure: unknown): PermanentMissKind | null {
  const status = typeof failure === "number"
    ? failure
    : failure && typeof failure === "object" && typeof (failure as { status?: unknown }).status === "number"
      ? (failure as { status: number }).status
      : null;
  if (status !== null) return status === 404 || status === 410 ? "not_found" : status === 403 ? "permission" : null;
  const kind = problemOf(failure)?.kind;
  return kind === "not_found" || kind === "permission" ? kind : null;
}

/**
 * A remote path in one spelling: forward slashes, no duplicate or trailing separators, `.`/`..` folded lexically.
 * The prefix keeps its kind, so a network share, a root-relative path and a drive-relative path never share a
 * key with the absolute paths they resemble: a miss remembered for one must not answer for another.
 */
export function normalizeRemotePath(path: string): string {
  const drive = /^[a-z]:/i.test(path) ? path.slice(0, 2).toLowerCase() : "";
  const unc = !drive && /^[\\/]{2}/.test(path);
  const driveAbsolute = /^[a-z]:[\\/]/i.test(path);
  const absolute = unc || driveAbsolute || path.startsWith("/") || path.startsWith("\\");
  const parts: string[] = [];
  // The share is the root of a network path, so `..` cannot climb past server and share.
  const floor = unc ? 2 : 0;
  for (const part of path.slice(drive.length).split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    if (part === "..") { if (parts.length > floor && parts[parts.length - 1] !== "..") parts.pop(); else if (!absolute) parts.push(part); continue; }
    parts.push(part);
  }
  const joined = parts.join("/");
  if (drive) return driveAbsolute ? `${drive}/${joined}` : `${drive}${joined}`;
  return unc ? `//${joined}` : absolute ? `/${joined}` : joined;
}

/** The cache key of a directory probe, scoped to the account, the device and the normalized path. */
export const directoryMissKey = (device: string, path: string): string => `dir:${device}:${normalizeRemotePath(path)}`;
/** The cache key of a media probe, scoped to the account (the cache itself) and the device. */
export const mediaMissKey = (device: string, id: string): string => `media:${device}:${id}`;

/**
 * One account's permanent misses. Switching accounts clears every entry and
 * bumps the generation, so a reply that was already in flight for the old
 * account cannot record into the new account's cache.
 */
export class NegativeCache {
  private entries = new Map<string, NegativeEntry>();
  private account: string | null = null;
  private generation = 0;

  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(
    ttlMs: number = NEGATIVE_CACHE_TTL_MS,
    maxEntries: number = NEGATIVE_CACHE_MAX_ENTRIES,
    now: () => number = Date.now,
  ) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
  }

  /** The current account, clearing everything when it changes. Returns the generation a probe must record under. */
  private scope(account: string): number {
    if (this.account !== account) {
      this.account = account;
      this.entries.clear();
      this.generation += 1;
    }
    return this.generation;
  }

  /** Start a probe under `account`: capture this before the request and hand it back to `record`. */
  begin(account: string): NegativeProbe {
    return { account, generation: this.scope(account) };
  }

  /**
   * The remembered miss for `key`, or null to probe. An explicit user
   * action bypasses the cache (and does not disturb the entry). A hit
   * never extends the window; an expired entry is dropped so the first
   * access after the window probes again.
   */
  lookup(account: string, key: string, explicit = false): NegativeEntry | null {
    this.scope(account);
    if (explicit) return null;
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(key);
      return null;
    }
    return entry;
  }

  /** Whether a probe still belongs to the current account, so its reply may change the cache. */
  isCurrent(probe: NegativeProbe): boolean {
    return probe.account === this.account && probe.generation === this.generation;
  }

  /**
   * Remember a confirmed permanent miss. A probe from a previous account
   * (its generation no longer current) records nothing and answers false.
   * Re-recording a live entry keeps its original expiry: the window is
   * never renewed.
   */
  record(probe: NegativeProbe, key: string, kind: PermanentMissKind): boolean {
    if (!this.isCurrent(probe)) return false;
    const existing = this.entries.get(key);
    if (existing && this.now() < existing.expiresAt) return true;
    this.entries.delete(key);
    while (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { kind, expiresAt: this.now() + this.ttlMs });
    return true;
  }

  /** The resource answered again (or an explicit action restored it): forget its miss at once. */
  forget(account: string, key: string): void {
    this.scope(account);
    this.entries.delete(key);
  }

  /** How many misses are remembered now (expired ones included until looked up). */
  get size(): number {
    return this.entries.size;
  }
}

/** The cache key of a thread's Git status probe (#479), scoped to the device, the thread and the folder it reads. */
export const gitStatusMissKey = (device: string, threadId: string, rootId?: string | null): string =>
  `git:${device}:${threadId}${rootId ? `:root:${rootId}` : ""}`;

/** The cache key of a project's branch read (#479), scoped to the account (the cache itself) and the project. */
export const branchMissKey = (projectId: string): string => `branches:${projectId}`;

/**
 * Git status reads that remember a deleted working folder (#479). The daemon answers `missing: true` for a folder that
 * no longer exists; that answer is served again for the cache's window instead of asking on every render, focus and
 * reconnect, and the first read after the window asks again, so a restored folder reappears. A denied read is the same
 * permanent-miss class: its failure is remembered for the same window and handed back without asking, so focus,
 * visibility and timers share one deadline instead of each re-probing a read that cannot succeed. Any other answer,
 * and any transient failure, is never remembered. An explicit action (Refresh) always asks.
 */
export class GitStatusMisses {
  private readonly last = new Map<string, { status: { missing?: boolean } } | { error: unknown }>();

  private readonly cache: NegativeCache;

  constructor(cache: NegativeCache = sharedNegativeCache) {
    this.cache = cache;
  }

  async read<T extends { missing?: boolean }>(account: string, key: string, fetch: () => Promise<T>, explicit = false): Promise<T> {
    const remembered = this.cache.lookup(account, key, explicit) ? this.last.get(key) : undefined;
    if (remembered) {
      if ("error" in remembered) throw remembered.error;
      return remembered.status as T;
    }
    const probe = this.cache.begin(account);
    let status: T;
    try {
      status = await fetch();
    } catch (error) {
      const miss = permanentMissKind(error);
      if (miss) this.remember(probe, key, miss, { error });
      else if (this.cache.isCurrent(probe)) {
        // A transient answer to an explicit probe ends the remembered miss:
        // the next read asks again instead of serving the old denial.
        this.cache.forget(account, key);
        this.last.delete(key);
      }
      throw error;
    }
    if (status.missing) this.remember(probe, key, "not_found", { status });
    else if (this.cache.isCurrent(probe)) {
      this.cache.forget(account, key);
      this.last.delete(key);
    }
    return status;
  }

  private remember(
    probe: NegativeProbe,
    key: string,
    kind: PermanentMissKind,
    entry: { status: { missing?: boolean } } | { error: unknown },
  ): void {
    if (!this.cache.record(probe, key, kind)) return;
    this.last.delete(key);
    this.last.set(key, entry);
    while (this.last.size > NEGATIVE_CACHE_MAX_ENTRIES) {
      const oldest = this.last.keys().next().value;
      if (oldest === undefined) break;
      this.last.delete(oldest);
    }
  }
}

/** The one cache every surface in a client shares, so a miss one view confirms spares the others the probe. */
export const sharedNegativeCache = new NegativeCache();

/** Git status reads through the shared cache: one surface confirming a deleted folder spares the others the probe. */
export const gitStatusMisses = new GitStatusMisses();
