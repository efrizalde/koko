// Pinning borrowed draft attachments (#1877), shared by desktop and mobile.
// A draft remembers a borrowed set as pinned only once the pin call succeeds:
// marking it before the call, or swallowing a failure, meant a machine away
// (or a daemon restarting) at draft load never retried while the draft stayed
// open, and the 24 hour grace sweep could collect the original file. Callers
// run `ensure` again on reconnect, so a failed attempt lands then.

type Attempt = {
  /** The latest pin asked for while this attempt runs, if any. */
  retry?: () => Promise<boolean>;
  promise: Promise<void>;
};

export class BorrowedPins {
  private pinned = new Set<string>();
  private inFlight = new Map<string, Attempt>();

  /**
   * Run `pin` for `key` unless that set is already pinned. The key is
   * remembered only when `pin` resolves true; a false or a throw leaves it
   * unpinned, so the next `ensure` (the reconnect) retries. An `ensure` that
   * lands while a pin is still running is that reconnect arriving early: it
   * must not be swallowed, or the running attempt failing after it leaves
   * nothing to retry. It queues one more attempt, with the newest `pin`,
   * and further calls while it runs queue no more.
   */
  async ensure(key: string, pin: () => Promise<boolean>): Promise<void> {
    if (!key || this.pinned.has(key)) return;
    const running = this.inFlight.get(key);
    if (running) {
      running.retry = pin;
      await running.promise;
      return;
    }
    const attempt: Attempt = { promise: Promise.resolve() };
    this.inFlight.set(key, attempt);
    attempt.promise = (async () => {
      let next: (() => Promise<boolean>) | undefined = pin;
      while (next) {
        attempt.retry = undefined;
        try {
          if (await next()) {
            this.pinned.add(key);
            break;
          }
        } catch {
          // Not pinned: a queued retry, or the next ensure, tries again.
        }
        next = attempt.retry;
      }
      if (this.inFlight.get(key) === attempt) this.inFlight.delete(key);
    })();
    await attempt.promise;
  }
}
