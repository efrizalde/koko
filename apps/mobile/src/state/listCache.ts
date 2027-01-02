// The last notes, tasks, schedules and provider lists of each machine, kept on the phone (#245, #248, #650), beside the
// machine set's own cache of projects and threads (`machines/cacheFile.ts`). A machine that is
// away, or has not answered yet after a cold start, shows them read-only. Bounded: the newest
// lists per machine only, a few machines, and a size cap; losing the file only costs the cache.
// A failed or unreadable read is never treated as an empty cache (#475): writes are held
// until a later read succeeds and merges under this session's fresher lists, so a transient
// storage hiccup cannot overwrite every other machine's lists. A parseable file of another
// version is a deliberate format change and still starts empty; `clear()` is the manual reset.

const VERSION = 1;
const WRITE_DELAY_MS = 2000;
const MAX_MACHINES = 8;
const MAX_ITEMS = 500;
const MAX_BYTES = 1024 * 1024;

export type ListKind = "notes" | "tasks" | "schedules" | "providers";

export interface ListCacheStorage {
  /** The saved text, or null when no file is saved. A read failure throws, so it is never read as "empty" (#475). */
  read(): string | null;
  write(text: string): void;
}

export interface ListCacheHealth {
  /** Consecutive failed reads of the saved file since the last successful one. */
  failures: number;
  /** True while writes are held because the saved file could not be read (#475). */
  blocked: boolean;
  /** True once failures reach 3: diagnosable instead of a silent repeated skip. */
  persistent: boolean;
  lastError?: string;
}

type Entry = { savedAt: number; items: unknown[] };
type Data = { v: number; machines: Record<string, Partial<Record<ListKind, Entry>>> };

export class ListCache {
  private data: Data = { v: VERSION, machines: {} };
  private loaded = false;
  private blocked = false;
  private failures = 0;
  private lastError: string | undefined;
  /** Machines wiped while blocked, so the recovered file cannot resurrect them. */
  private readonly wipedWhileBlocked = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly storage: ListCacheStorage;
  private readonly delayMs: number;
  constructor(storage: ListCacheStorage, delayMs = WRITE_DELAY_MS) {
    this.storage = storage;
    this.delayMs = delayMs;
  }

  /** Read health for diagnostics; a persistent failure surfaces here, `clear()` resets. */
  health(): ListCacheHealth {
    return {
      failures: this.failures,
      blocked: this.blocked,
      persistent: this.failures >= 3,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }

  private noteFailure(error: unknown): Data {
    this.blocked = true;
    this.failures++;
    this.lastError = error instanceof Error ? error.message : String(error);
    return this.data;
  }

  private load(): Data {
    if (this.loaded && !this.blocked) return this.data;
    let text: string | null;
    try {
      text = this.storage.read();
    } catch (error) {
      return this.noteFailure(error);
    }
    if (!text) {
      this.loaded = true;
      this.blocked = false;
      this.failures = 0;
      this.lastError = undefined;
      this.wipedWhileBlocked.clear();
      return this.data;
    }
    let parsed: Data;
    try {
      parsed = JSON.parse(text) as Data;
    } catch (error) {
      return this.noteFailure(error);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !parsed.machines || typeof parsed.machines !== "object" || Array.isArray(parsed.machines)) {
      return this.noteFailure(new Error("Saved list cache is not a readable cache file"));
    }
    if (parsed.v === VERSION) {
      // Recovered lists fill in under this session's fresher ones, kind by kind.
      for (const [machineId, kinds] of Object.entries(parsed.machines)) {
        if (this.wipedWhileBlocked.has(machineId) || !kinds || typeof kinds !== "object") continue;
        this.data.machines[machineId] = { ...kinds, ...this.data.machines[machineId] };
      }
      this.boundMachines();
    }
    // Another version is a deliberate format change: start from the session alone.
    this.loaded = true;
    this.blocked = false;
    this.failures = 0;
    this.lastError = undefined;
    this.wipedWhileBlocked.clear();
    return this.data;
  }

  private boundMachines() {
    const ids = Object.keys(this.data.machines);
    if (ids.length <= MAX_MACHINES) return;
    const newest = (id: string) => Math.max(0, ...Object.values(this.data.machines[id] ?? {}).map((entry) => entry?.savedAt ?? 0));
    for (const id of ids.sort((a, b) => newest(b) - newest(a)).slice(MAX_MACHINES)) delete this.data.machines[id];
  }

  get<T>(machineId: string | undefined, kind: ListKind): T[] | undefined {
    if (!machineId) return undefined;
    const items = this.load().machines[machineId]?.[kind]?.items;
    return Array.isArray(items) ? (items as T[]) : undefined;
  }

  put(machineId: string | undefined, kind: ListKind, items: readonly unknown[]) {
    if (!machineId) return;
    const data = this.load();
    let kept = items.slice(0, MAX_ITEMS);
    while (kept.length && JSON.stringify(kept).length > MAX_BYTES) kept = kept.slice(0, Math.floor(kept.length * 0.8));
    data.machines[machineId] = { ...data.machines[machineId], [kind]: { savedAt: Date.now(), items: kept } };
    // A wipe remembered while blocked stands until the saved file is read:
    // a fresh list for the same machine must not let its wiped lists merge
    // back in under the new one when the file recovers.
    this.boundMachines();
    this.schedule();
  }

  /** A machine left this phone: its lists go, even if they only exist in a file that cannot be read yet. */
  wipeMachine(machineId: string) {
    const data = this.load();
    const had = !!data.machines[machineId];
    delete data.machines[machineId];
    if (this.blocked) this.wipedWhileBlocked.add(machineId);
    if (had || this.blocked) this.schedule();
  }

  /** The bounded manual reset: overwrites even a file that could not be read. */
  clear() {
    this.data = { v: VERSION, machines: {} };
    this.loaded = true;
    this.blocked = false;
    this.failures = 0;
    this.lastError = undefined;
    this.wipedWhileBlocked.clear();
    this.schedule();
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.loaded && !this.blocked) return;
    // Held while the saved file cannot be read (#475); retry once here, and
    // only write once the recovered lists have merged under this session's.
    if (this.blocked) this.load();
    if (this.blocked) return;
    this.storage.write(JSON.stringify(this.data));
  }

  private schedule() {
    this.timer ??= setTimeout(() => this.flush(), this.delayMs);
  }
}

let storage: ListCacheStorage = { read: () => null, write: () => {} };
let storageConfigured = false;
let shared: ListCache | undefined;
/** Whether `setListCacheStorage` has attached a real backing store yet. */
export function hasListCacheStorage(): boolean {
  return storageConfigured;
}
/** Where the app's list cache lives; `runtime.ts` sets the document-folder file at boot (`listCacheFile.ts`). */
export function setListCacheStorage(next: ListCacheStorage) {
  storage = next;
  storageConfigured = true;
  shared = undefined;
}
/** The app's list cache. Without storage (tests, before boot) it keeps nothing. */
export function listCache(): ListCache {
  return (shared ??= new ListCache(storage));
}
