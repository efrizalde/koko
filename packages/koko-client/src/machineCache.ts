// A bounded offline cache of each machine's lists (design §5.1): the last
// projects and the newest thread summaries, never transcripts. The cache is
// storage-agnostic: GPUIX hands it a file in the client config dir, mobile a
// file from expo-file-system. A machine's entry is always replaced whole.
// A failed or unreadable saved file is never treated as an empty cache
// (#475): persisting is held until a later read succeeds (fresh entries stay
// in memory and merge over the recovered file), so a transient storage
// hiccup cannot overwrite every other machine's lists. A parseable file of
// another version is a deliberate format change and still starts empty;
// `clear()` is the bounded manual reset.
import type { Project, Thread } from "./types.ts";

export interface CacheStorage {
  /** The whole cache as text, or nothing when none is saved. */
  read(): string | null | undefined | Promise<string | null | undefined>;
  write(text: string): void | Promise<void>;
  /** Write out anything `write` is holding back for a quiet moment, now. */
  flush?(): void | Promise<void>;
}

export interface CacheLimits {
  /** Newest thread summaries kept per machine. */
  threadsPerMachine: number;
  projectsPerMachine: number;
  /** Machines kept; the least recently saved go first. */
  machines: number;
  /** Serialized size of one machine's entry; the oldest threads go first. */
  bytesPerMachine: number;
}

export const DEFAULT_CACHE_LIMITS: CacheLimits = {
  threadsPerMachine: 300,
  projectsPerMachine: 500,
  machines: 16,
  bytesPerMachine: 1024 * 1024,
};

export interface MachineSnapshot {
  machineId: string;
  /** When this machine's lists were last read from it, in ms since the epoch. */
  savedAt: number;
  projects: Project[];
  threads: Thread[];
}

const VERSION = 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rows<T extends { id: string }>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter((row) => isRecord(row) && typeof row.id === "string") as T[]) : [];
}

/** Newest first; `updated_at` is RFC 3339 so text order is time order. */
function newestFirst(a: Thread, b: Thread): number {
  return (b.updated_at ?? "").localeCompare(a.updated_at ?? "");
}

export interface MachineCacheHealth {
  /** Consecutive failed reads of the saved file since the last successful one. */
  failures: number;
  /** True while persisting is held because the saved file could not be read (#475). */
  blocked: boolean;
  /** True once failures reach 3: diagnosable instead of a silent repeated skip. */
  persistent: boolean;
  lastError?: string;
}

export class MachineCache {
  private readonly limits: CacheLimits;
  private readonly entries = new Map<string, MachineSnapshot>();
  private writing: Promise<void> = Promise.resolve();
  private dirty = false;
  private gen = 0;
  /** The saved file could not be read: hold persists so it is never overwritten blind (#475). */
  private blocked = false;
  private failures = 0;
  private lastError: string | undefined;
  private loading: Promise<void> | undefined;
  /** Machines deleted while blocked, so the recovered file cannot resurrect them. */
  private readonly deletedWhileBlocked = new Set<string>();

  private readonly storage: CacheStorage | undefined;

  constructor(storage?: CacheStorage, limits: Partial<CacheLimits> = {}) {
    this.storage = storage;
    this.limits = { ...DEFAULT_CACHE_LIMITS, ...limits };
  }

  /** Read health for diagnostics; a persistent failure surfaces here, `clear()` resets. */
  health(): MachineCacheHealth {
    return {
      failures: this.failures,
      blocked: this.blocked,
      persistent: this.failures >= 3,
      ...(this.lastError !== undefined ? { lastError: this.lastError } : {}),
    };
  }

  private noteFailure(error: unknown) {
    this.blocked = true;
    this.failures++;
    this.lastError = error instanceof Error ? error.message : String(error);
  }

  private noteSuccess() {
    const wasBlocked = this.blocked;
    this.blocked = false;
    this.failures = 0;
    this.lastError = undefined;
    // Entries put while blocked merge over the recovered file; persist them now.
    if (wasBlocked) {
      this.persist();
      this.deletedWhileBlocked.clear();
    }
  }

  /**
   * Read what was saved, never thrown. An absent file and a parseable
   * other-version file start empty; a read failure or unreadable contents
   * hold persisting (#475) until a later `load()` succeeds, so the saved
   * lists of every other machine survive the hiccup.
   */
  load(): Promise<void> {
    this.loading ??= this.readSaved().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  private async readSaved(): Promise<void> {
    const gen = this.gen;
    let text: string | null | undefined;
    try {
      text = await this.storage?.read();
    } catch (error) {
      if (this.gen === gen) this.noteFailure(error);
      return;
    }
    if (this.gen !== gen) return;
    if (!text) {
      this.noteSuccess();
      return;
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch (error) {
      this.noteFailure(error);
      return;
    }
    if (!isRecord(data) || !Array.isArray(data.machines)) {
      this.noteFailure(new Error("Saved machine cache is not a readable cache file"));
      return;
    }
    if (data.v !== VERSION) {
      // A deliberate format change, not a transient failure: start empty.
      this.noteSuccess();
      return;
    }
    for (const raw of data.machines) {
      if (!isRecord(raw) || typeof raw.machineId !== "string" || typeof raw.savedAt !== "number") continue;
      // A fresher put() made before load finished wins; a delete while blocked stays deleted.
      if (this.entries.has(raw.machineId) || this.deletedWhileBlocked.has(raw.machineId)) continue;
      this.entries.set(
        raw.machineId,
        this.bounded({
          machineId: raw.machineId,
          savedAt: raw.savedAt,
          projects: rows<Project>(raw.projects),
          threads: rows<Thread>(raw.threads),
        }),
      );
    }
    this.evict();
    this.noteSuccess();
  }

  get(machineId: string): MachineSnapshot | undefined {
    return this.entries.get(machineId);
  }

  machineIds(): string[] {
    return [...this.entries.keys()];
  }

  /** Replace this machine's entry with a fresh read. Nothing of the old entry survives. */
  put(machineId: string, lists: { projects: readonly Project[]; threads: readonly Thread[] }, savedAt: number): MachineSnapshot {
    const snapshot = this.bounded({
      machineId,
      savedAt,
      projects: [...lists.projects],
      threads: [...lists.threads],
    });
    this.entries.delete(machineId);
    this.entries.set(machineId, snapshot);
    this.deletedWhileBlocked.delete(machineId);
    this.evict();
    this.persist();
    return snapshot;
  }

  /**
   * A confirmed archive (#909): take the thread out of the machine's cached
   * entry and write the file now, so a force-close before the next list read
   * cannot resurrect it at startup. No entry, nothing to resurrect: no
   * partial entry is invented. Returns whether the entry changed.
   */
  removeThread(machineId: string, threadId: string, savedAt: number): boolean {
    const entry = this.entries.get(machineId);
    if (!entry || !entry.threads.some((thread) => thread.id === threadId)) return false;
    this.entries.set(machineId, { ...entry, savedAt, threads: entry.threads.filter((thread) => thread.id !== threadId) });
    this.persistNow();
    return true;
  }

  /**
   * A confirmed restore (#909): put the thread back into the machine's cached
   * entry and write the file now, the mirror of `removeThread`. A row the
   * entry already holds at a newer `last_seq` is left alone.
   */
  upsertThread(machineId: string, thread: Thread, savedAt: number): boolean {
    const entry = this.entries.get(machineId);
    if (!entry) return false;
    const listed = entry.threads.find((held) => held.id === thread.id);
    if (listed && listed.last_seq > thread.last_seq && listed.status !== "archived") return false;
    if (listed === thread) return false;
    const threads = listed
      ? entry.threads.map((held) => (held.id === thread.id ? thread : held))
      : [thread, ...entry.threads];
    this.entries.set(machineId, this.bounded({ ...entry, savedAt, threads }));
    this.persistNow();
    return true;
  }

  delete(machineId: string): void {
    const had = this.entries.delete(machineId);
    if (this.blocked) this.deletedWhileBlocked.add(machineId);
    if (had || this.blocked) this.persist();
  }

  /** The bounded manual reset: overwrites even a file that could not be read. */
  clear(): void {
    this.gen++;
    this.entries.clear();
    this.blocked = false;
    this.failures = 0;
    this.lastError = undefined;
    this.persist();
  }

  /** Resolves when everything put so far is written, held-back storage writes included. */
  async flush(): Promise<void> {
    await this.writing;
    if (!this.blocked) await this.storage?.flush?.();
  }

  /** Persist and push the write through storage's quiet-moment delay (#909). */
  private persistNow() {
    this.persist();
    void this.flush().catch(() => {});
  }

  private bounded(snapshot: MachineSnapshot): MachineSnapshot {
    const { threadsPerMachine, projectsPerMachine, bytesPerMachine } = this.limits;
    let threads = [...snapshot.threads].sort(newestFirst).slice(0, threadsPerMachine);
    let projects = snapshot.projects.slice(0, projectsPerMachine);
    let size = JSON.stringify({ projects, threads }).length;
    while (size > bytesPerMachine && threads.length > 0) {
      threads = threads.slice(0, Math.floor(threads.length * 0.8));
      size = JSON.stringify({ projects, threads }).length;
    }
    while (size > bytesPerMachine && projects.length > 0) {
      projects = projects.slice(0, Math.floor(projects.length * 0.8));
      size = JSON.stringify({ projects, threads }).length;
    }
    return { machineId: snapshot.machineId, savedAt: snapshot.savedAt, projects, threads };
  }

  private evict() {
    if (this.entries.size <= this.limits.machines) return;
    const keep = [...this.entries.values()]
      .sort((a, b) => b.savedAt - a.savedAt)
      .slice(0, this.limits.machines)
      .map((entry) => entry.machineId);
    for (const id of [...this.entries.keys()]) if (!keep.includes(id)) this.entries.delete(id);
  }

  /** Writes are serialized and coalesced: several puts in a row write once. */
  private persist() {
    if (!this.storage || this.dirty) return;
    if (this.blocked) {
      // Never overwrite a saved file we could not read (#475). Retry the
      // read; a success merges and persists, a failure keeps holding.
      void this.load();
      return;
    }
    this.dirty = true;
    this.writing = this.writing.then(async () => {
      this.dirty = false;
      try {
        await this.storage?.write(JSON.stringify({ v: VERSION, machines: [...this.entries.values()] }));
      } catch {
        // A full disk must not break the app; the next put writes again.
      }
    });
  }
}
