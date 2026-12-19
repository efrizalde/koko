// The attachment pre-upload queue (#395), kept free of native modules so its
// rules are testable in Node: bounded concurrency, send adopts in-flight
// uploads instead of restarting them, a failed file retries alone, completed
// files are never re-uploaded, and cancelling discards late replies and
// cleans the staged local copy exactly once.

export type UploadState = "queued" | "uploading" | "done" | "failed";

export interface UploadEntry<Meta, Result> {
  id: string;
  meta: Meta;
  state: UploadState;
  result?: Result;
  error?: string;
  /** 0..1 while uploading, when the transport reports it. */
  progress?: number;
  attempts: number;
}

export class UploadCancelledError extends Error {
  readonly entryId: string;
  constructor(entryId: string) {
    super("Upload cancelled.");
    this.name = "UploadCancelledError";
    this.entryId = entryId;
  }
}

export class UploadFailedError extends Error {
  readonly entryId: string;
  constructor(entryId: string, message: string) {
    super(message);
    this.name = "UploadFailedError";
    this.entryId = entryId;
  }
}

interface Internal<Meta, Result> extends UploadEntry<Meta, Result> {
  controller?: AbortController;
  cleaned: boolean;
  /** Failures absorbed by backgrounding; the first one requeues for the return. */
  backgroundFailures: number;
}

export interface UploadQueueOptions<Meta, Result> {
  concurrency?: number;
  run: (
    entry: UploadEntry<Meta, Result>,
    signal: AbortSignal,
    reportProgress: (fraction: number) => void,
  ) => Promise<Result>;
  /** Delete the staged local copy. Called exactly once per entry: on success or on cancel, never on failure. */
  cleanup?: (entry: UploadEntry<Meta, Result>, reason: "done" | "cancelled") => void;
  onChange?: (entries: readonly UploadEntry<Meta, Result>[]) => void;
}

export const UPLOAD_CONCURRENCY = 3;

export class AttachmentUploadQueue<Meta, Result> {
  private readonly concurrency: number;
  private readonly run: UploadQueueOptions<Meta, Result>["run"];
  private readonly cleanup?: UploadQueueOptions<Meta, Result>["cleanup"];
  private readonly onChange?: UploadQueueOptions<Meta, Result>["onChange"];
  private readonly byId = new Map<string, Internal<Meta, Result>>();
  private readonly order: string[] = [];
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly UploadEntry<Meta, Result>[] = [];
  private backgrounded = false;

  constructor(options: UploadQueueOptions<Meta, Result>) {
    this.concurrency = Math.max(1, options.concurrency ?? UPLOAD_CONCURRENCY);
    this.run = options.run;
    this.cleanup = options.cleanup;
    this.onChange = options.onChange;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** Stable between changes, for `useSyncExternalStore`. */
  entries = (): readonly UploadEntry<Meta, Result>[] => this.snapshot;

  get(id: string): UploadEntry<Meta, Result> | undefined {
    const entry = this.byId.get(id);
    return entry ? publicEntry(entry) : undefined;
  }

  /**
   * Queue a picked file for pre-upload. Adding an id that is already queued
   * (a restored manifest meeting a live queue) is a no-op, so adoption can
   * never double-register an upload. A restored `result` lands as done and
   * is never re-uploaded.
   */
  add(id: string, meta: Meta, restored?: { result?: Result; failed?: boolean }): UploadEntry<Meta, Result> {
    const known = this.byId.get(id);
    if (known) return publicEntry(known);
    const entry: Internal<Meta, Result> = {
      id,
      meta,
      state: restored?.result !== undefined ? "done" : restored?.failed ? "failed" : "queued",
      ...(restored?.result !== undefined ? { result: restored.result } : {}),
      attempts: 0,
      cleaned: restored?.result !== undefined,
      backgroundFailures: 0,
    };
    this.byId.set(id, entry);
    this.order.push(id);
    this.emit();
    this.pump();
    return publicEntry(entry);
  }

  /** Retry one failed file; completed and in-flight files are untouched. */
  retry(id: string): boolean {
    const entry = this.byId.get(id);
    if (!entry || entry.state !== "failed") return false;
    entry.state = "queued";
    entry.error = undefined;
    entry.progress = undefined;
    entry.backgroundFailures = 0;
    this.emit();
    this.pump();
    return true;
  }

  /**
   * Cancel (or remove a finished) entry: a queued file never starts, an
   * in-flight transfer is aborted and its late reply discarded, and the
   * staged copy is cleaned up exactly once across cancel, success and
   * removal paths.
   */
  cancel(id: string): boolean {
    const entry = this.byId.get(id);
    if (!entry) return false;
    this.byId.delete(id);
    this.order.splice(this.order.indexOf(id), 1);
    entry.controller?.abort();
    this.cleanOnce(entry, "cancelled");
    this.emit();
    this.pump();
    return true;
  }

  /**
   * Take an entry out of this queue whole, for another composer's queue (the
   * thread moved to another machine and its draft follows). An in-flight
   * transfer aborts and its late reply is discarded, but the staged copy is
   * not cleaned up: the receiving queue owns it now.
   */
  detach(id: string): UploadEntry<Meta, Result> | undefined {
    const entry = this.byId.get(id);
    if (!entry) return undefined;
    this.byId.delete(id);
    this.order.splice(this.order.indexOf(id), 1);
    entry.controller?.abort();
    this.emit();
    this.pump();
    return publicEntry(entry);
  }

  /** Drop finished entries after a send adopted them; nothing is re-cleaned. */
  forgetDone(ids?: readonly string[]): void {
    let changed = false;
    for (const id of ids ?? [...this.order]) {
      const entry = this.byId.get(id);
      if (!entry || entry.state !== "done") continue;
      this.byId.delete(id);
      this.order.splice(this.order.indexOf(id), 1);
      changed = true;
    }
    if (changed) this.emit();
  }

  /**
   * The app backgrounded or returned. Backgrounding alone never pauses the
   * queue: queued files still start, through the OS background-transfer
   * session, so a send tapped just before switching apps keeps delivering
   * while the link is online. A failure that lands while backgrounded is
   * not the file's fault, so the first one requeues and that file alone
   * waits for the return (or a reconnect) instead of failing the send or
   * retrying against a suspended app. A second background failure is
   * reported as a failure.
   */
  setBackgrounded(backgrounded: boolean): void {
    if (this.backgrounded === backgrounded) return;
    this.backgrounded = backgrounded;
    if (!backgrounded) this.pump();
  }

  /**
   * Adopt the current uploads for a send: waits for the in-flight transfers
   * as they are (never restarting one) and resolves with results in pick
   * order. Rejects with the first failed or cancelled file; the entries stay
   * queued so that file alone can retry.
   */
  async adopt(ids?: readonly string[]): Promise<Result[]> {
    const wanted = ids ?? [...this.order];
    for (;;) {
      const entries = wanted.map((id) => this.byId.get(id));
      const cancelled = wanted.find((_, i) => !entries[i]);
      if (cancelled) throw new UploadCancelledError(cancelled);
      const failed = entries.find((e) => e!.state === "failed");
      if (failed) throw new UploadFailedError(failed.id, failed.error ?? "Unable to attach this file. Check your connection and try again.");
      if (entries.every((e) => e!.state === "done")) return entries.map((e) => e!.result as Result);
      await new Promise<void>((resolve) => {
        const unsubscribe = this.subscribe(() => {
          unsubscribe();
          resolve();
        });
      });
    }
  }

  private pump(): void {
    // Foreground is not a precondition: queued files start while
    // backgrounded too, under the OS background session, until the OS
    // budget is the cutoff. Only a file that already failed once while
    // backgrounded waits, so a suspended app never hot-retries it; it
    // resumes on return through `setBackgrounded(false)`.
    let active = [...this.byId.values()].filter((e) => e.state === "uploading").length;
    for (const id of this.order) {
      if (active >= this.concurrency) return;
      const entry = this.byId.get(id);
      if (!entry || entry.state !== "queued") continue;
      if (this.backgrounded && entry.backgroundFailures > 0) continue;
      active++;
      void this.start(entry);
    }
  }

  private async start(entry: Internal<Meta, Result>): Promise<void> {
    entry.state = "uploading";
    entry.attempts++;
    entry.progress = undefined;
    const controller = new AbortController();
    entry.controller = controller;
    this.emit();
    try {
      const result = await this.run(publicEntry(entry), controller.signal, (fraction) => {
        if (this.byId.get(entry.id) !== entry || entry.state !== "uploading") return;
        const next = Math.min(1, Math.max(0, fraction));
        if (entry.progress !== undefined && Math.abs(entry.progress - next) < 0.02 && next < 1) return;
        entry.progress = next;
        this.emit();
      });
      // Cancelled (or replaced) while in flight: discard the late reply.
      if (this.byId.get(entry.id) !== entry) return;
      entry.state = "done";
      entry.result = result;
      entry.error = undefined;
      entry.progress = 1;
      entry.controller = undefined;
      this.cleanOnce(entry, "done");
    } catch (error) {
      if (this.byId.get(entry.id) !== entry) return;
      entry.controller = undefined;
      entry.progress = undefined;
      if (this.backgrounded && entry.backgroundFailures === 0 && !controller.signal.aborted) {
        entry.backgroundFailures++;
        entry.state = "queued";
      } else {
        entry.state = "failed";
        entry.error = error instanceof Error ? error.message : String(error);
      }
    }
    this.emit();
    this.pump();
  }

  private cleanOnce(entry: Internal<Meta, Result>, reason: "done" | "cancelled"): void {
    if (entry.cleaned) return;
    entry.cleaned = true;
    try {
      this.cleanup?.(publicEntry(entry), reason);
    } catch {
      // Staged-file cleanup is best-effort; a leftover cache file is swept later.
    }
  }

  private emit(): void {
    this.snapshot = this.order
      .map((id) => this.byId.get(id))
      .filter((e): e is Internal<Meta, Result> => !!e)
      .map(publicEntry);
    this.onChange?.(this.snapshot);
    for (const listener of [...this.listeners]) listener();
  }
}

function publicEntry<Meta, Result>(entry: Internal<Meta, Result>): UploadEntry<Meta, Result> {
  return {
    id: entry.id,
    meta: entry.meta,
    state: entry.state,
    ...(entry.result !== undefined ? { result: entry.result } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
    ...(entry.progress !== undefined ? { progress: entry.progress } : {}),
    attempts: entry.attempts,
  };
}

// --- The persisted manifest -------------------------------------------------
// What survives the app being killed mid-upload: the staged file, where it
// was going, and whether it already arrived. Credentials are never stored;
// the request is rebuilt from the owner's client on resume, and the upload
// id makes the daemon return the same asset if the first attempt landed.

export interface PersistedUpload<Meta, Result> {
  id: string;
  meta: Meta;
  state: "queued" | "done" | "failed";
  result?: Result;
}

export function serializeUploads<Meta, Result>(
  entries: readonly UploadEntry<Meta, Result>[],
): PersistedUpload<Meta, Result>[] {
  return entries.map((entry) => ({
    id: entry.id,
    meta: entry.meta,
    // An upload interrupted by the app dying resumes as queued.
    state: entry.state === "done" ? "done" : entry.state === "failed" ? "failed" : "queued",
    ...(entry.state === "done" && entry.result !== undefined ? { result: entry.result } : {}),
  }));
}

export function parseUploads<Meta, Result>(
  value: unknown,
  validMeta: (meta: unknown) => meta is Meta,
  validResult: (result: unknown) => result is Result,
): PersistedUpload<Meta, Result>[] {
  if (!Array.isArray(value)) return [];
  const out: PersistedUpload<Meta, Result>[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const { id, meta, state, result } = item as Record<string, unknown>;
    if (typeof id !== "string" || !id || seen.has(id) || !validMeta(meta)) continue;
    if (state !== "queued" && state !== "done" && state !== "failed") continue;
    if (state === "done" && !validResult(result)) continue;
    seen.add(id);
    out.push({
      id,
      meta,
      state,
      ...(state === "done" ? { result: result as Result } : {}),
    });
  }
  return out;
}

// --- The staged-file sweep ---------------------------------------------------
// Staged copies are deleted only when every manifest was read successfully
// (#475): a manifest that cannot be read or parsed may still name copies, so
// treating it as naming nothing would delete media a composer still needs.
// A skipped sweep deletes nothing and is retried on a later cycle.

export interface StagedSweepPlan {
  /** Staged copies no queue or manifest names; empty whenever the sweep is skipped. */
  deleteUris: string[];
  /** True when a manifest failure held the sweep: nothing may be deleted this cycle. */
  skipped: boolean;
}

export function planStagedSweep(input: {
  stagedUris: readonly string[];
  namedUris: Iterable<string>;
  manifestFailures: number;
}): StagedSweepPlan {
  if (input.manifestFailures > 0) return { deleteUris: [], skipped: true };
  const named = new Set(input.namedUris);
  return {
    deleteUris: [...new Set(input.stagedUris)].filter((uri) => !named.has(uri)),
    skipped: false,
  };
}
