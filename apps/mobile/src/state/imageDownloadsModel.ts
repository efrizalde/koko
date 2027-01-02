// Bounded, cancellable image downloads (#395), free of native modules so the
// rules are testable in Node. Several views of one image share a download;
// when the last view goes away, a still-queued read is intercepted before it
// is sent, an in-flight connection is closed exactly once by identity across
// the cancel, fallback and cleanup paths, late replies are discarded, and
// the resume state is kept so the next view continues instead of restarting.

export interface DownloadTaskHandle<Result, Resume> {
  promise: Promise<Result>;
  /** Close the connection, keeping resume state when the transport offers it. */
  pause?: () => Promise<Resume | null>;
  /** Close the connection without resume state. */
  cancel: () => void;
}

export interface DownloadQueueOptions<Result, Resume> {
  concurrency?: number;
  /** Completed downloads kept for the session. */
  keep?: number;
  start: (key: string, resume: Resume | undefined) => DownloadTaskHandle<Result, Resume>;
}

interface Entry<Result, Resume> {
  key: string;
  state: "queued" | "active" | "done";
  refs: number;
  result?: Result;
  resume?: Resume;
  task?: DownloadTaskHandle<Result, Resume>;
  /** The task identity whose connection was already closed; closing is once per task. */
  closedTask?: DownloadTaskHandle<Result, Resume>;
  /** The previous connection is still closing; a new view waits for its resume state. */
  closing?: boolean;
  waiters: { resolve: (r: Result) => void; reject: (e: unknown) => void }[];
}

export const DOWNLOAD_CONCURRENCY = 4;

export class ImageDownloadQueue<Result, Resume = unknown> {
  private readonly concurrency: number;
  private readonly keep: number;
  private readonly startTask: DownloadQueueOptions<Result, Resume>["start"];
  private readonly entries = new Map<string, Entry<Result, Resume>>();
  private readonly queue: string[] = [];

  constructor(options: DownloadQueueOptions<Result, Resume>) {
    this.concurrency = Math.max(1, options.concurrency ?? DOWNLOAD_CONCURRENCY);
    this.keep = Math.max(1, options.keep ?? 200);
    this.startTask = options.start;
  }

  /**
   * One view's hold on a download. `release` when the view goes away;
   * releasing the last hold cancels as described above. A completed download
   * resolves immediately from the session cache.
   */
  acquire(key: string): { promise: Promise<Result>; release: () => void } {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { key, state: "queued", refs: 0, waiters: [] };
      this.entries.set(key, entry);
      this.queue.push(key);
    }
    entry.refs++;
    // A cancelled entry kept only its resume state; requeue it for this view.
    if (entry.state === "queued" && !entry.closing && !this.queue.includes(key)) this.queue.push(key);
    // Touch for LRU order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    const promise =
      entry.state === "done"
        ? Promise.resolve(entry.result as Result)
        : new Promise<Result>((resolve, reject) => entry!.waiters.push({ resolve, reject }));
    // A released view may never await this; keep its rejection handled.
    promise.catch(() => {});
    this.pump();
    let released = false;
    return {
      promise,
      release: () => {
        if (released) return;
        released = true;
        this.release(entry!);
      },
    };
  }

  /** Forget a completed (or failed) download so the next view fetches again. In-flight downloads are untouched. */
  evict(key: string): void {
    const entry = this.entries.get(key);
    if (!entry || entry.state === "active" || entry.state === "queued") return;
    this.entries.delete(key);
  }

  private release(entry: Entry<Result, Resume>): void {
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs > 0 || entry.state === "done") return;
    if (entry.state === "queued") {
      // Intercepted before it was sent. A fresh read leaves nothing behind,
      // but a resumed one keeps its resume state for the next view.
      this.dequeue(entry.key);
      // Still closing: the close landing decides whether this entry stays.
      if (!entry.closing) {
        if (entry.resume === undefined) this.entries.delete(entry.key);
        else this.trim();
      }
      this.settle(entry, new Error("Download cancelled."));
      return;
    }
    // Active and nobody is watching: close the connection once, keep the
    // resume state for the next view, and discard the late reply.
    const task = entry.task;
    entry.state = "queued";
    entry.task = undefined;
    this.settle(entry, new Error("Download cancelled."));
    if (task) {
      entry.closing = true;
      void this.closeOnce(entry, task).finally(() => {
        entry.closing = false;
        if (entry.refs > 0 && entry.state === "queued") {
          if (!this.queue.includes(entry.key)) this.queue.push(entry.key);
        } else if (entry.refs === 0 && entry.state === "queued") {
          if (entry.resume === undefined && this.entries.get(entry.key) === entry)
            this.entries.delete(entry.key);
          else this.trim();
        }
        this.pump();
      });
    }
    // The entry stays, holding only its resume state, until evicted by age.
    this.trim();
    this.pump();
  }

  private async closeOnce(entry: Entry<Result, Resume>, task: DownloadTaskHandle<Result, Resume>): Promise<void> {
    if (entry.closedTask === task) return;
    entry.closedTask = task;
    try {
      const resume = task.pause ? await task.pause() : null;
      if (resume != null) {
        entry.resume = resume;
        return;
      }
      task.cancel();
    } catch {
      // The fallback close is still exactly once: pause failing must not
      // leave the connection open, and a second close must not happen.
      try {
        task.cancel();
      } catch {
        // Already closed by the transport.
      }
    }
  }

  private settle(entry: Entry<Result, Resume>, error?: unknown): void {
    const waiters = entry.waiters;
    entry.waiters = [];
    for (const waiter of waiters) {
      if (error !== undefined) waiter.reject(error);
      else waiter.resolve(entry.result as Result);
    }
  }

  private dequeue(key: string): void {
    const at = this.queue.indexOf(key);
    if (at >= 0) this.queue.splice(at, 1);
  }

  private trim(): void {
    while (this.entries.size > this.keep) {
      const oldest = [...this.entries.values()].find((e) => e.state === "done" || (e.state === "queued" && e.refs === 0 && !this.queue.includes(e.key)));
      if (!oldest) return;
      this.entries.delete(oldest.key);
    }
  }

  private pump(): void {
    let active = [...this.entries.values()].filter((e) => e.state === "active").length;
    while (active < this.concurrency && this.queue.length) {
      const key = this.queue.shift()!;
      const entry = this.entries.get(key);
      if (!entry || entry.state !== "queued" || entry.refs === 0 || entry.closing) continue;
      active++;
      entry.state = "active";
      let task: DownloadTaskHandle<Result, Resume>;
      try {
        task = this.startTask(key, entry.resume);
      } catch (error) {
        entry.state = "queued";
        this.entries.delete(key);
        this.settle(entry, error);
        active--;
        continue;
      }
      entry.task = task;
      task.promise.then(
        (result) => {
          // A late reply after cancel (identity no longer current) is discarded.
          if (entry.task !== task) return;
          entry.task = undefined;
          entry.state = "done";
          entry.result = result;
          entry.resume = undefined;
          this.settle(entry);
          this.trim();
          this.pump();
        },
        (error) => {
          if (entry.task !== task) return;
          entry.task = undefined;
          // A failed download is forgotten so the next view fetches again;
          // its resume state, when the transport kept one, survives.
          this.entries.delete(key);
          this.settle(entry, error);
          this.pump();
        },
      );
    }
  }
}
