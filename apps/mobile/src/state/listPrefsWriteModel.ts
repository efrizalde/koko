// Delayed list preference writes, kept pure so the timing rule is testable:
// one pending value per machine, written together after a quiet spell. A
// change on a second machine must never cancel the first machine's pending
// write, or switching machines quickly loses the first machine's unread
// marks, project order, and dismissals on the next launch.

export class DelayedListPrefsWrites<T> {
  private pending = new Map<string, T>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private write: (environmentId: string, value: T) => void;
  private delayMs: number;

  constructor(write: (environmentId: string, value: T) => void, delayMs = 400) {
    this.write = write;
    this.delayMs = delayMs;
  }

  /** Queue this machine's latest value; other machines keep theirs. */
  schedule(environmentId: string, value: T) {
    this.pending.set(environmentId, value);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delayMs);
  }

  /** Drop one machine's pending write, leaving the others queued. */
  cancel(environmentId: string) {
    this.pending.delete(environmentId);
    if (!this.pending.size) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /** Drop every pending write. */
  cancelAll() {
    this.pending.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private flush() {
    this.timer = undefined;
    const entries = [...this.pending];
    this.pending.clear();
    for (const [environmentId, value] of entries) this.write(environmentId, value);
  }
}
