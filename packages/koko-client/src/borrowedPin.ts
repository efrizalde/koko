// Pinning borrowed draft attachments (#1877), shared by desktop and mobile.
// A draft remembers a borrowed set as pinned only once the pin call succeeds:
// marking it before the call, or swallowing a failure, meant a machine away
// (or a daemon restarting) at draft load never retried while the draft stayed
// open, and the 24 hour grace sweep could collect the original file. Callers
// run `ensure` again on reconnect, so a failed attempt lands then.

export class BorrowedPins {
  private pinned = new Set<string>();
  private inFlight = new Set<string>();

  /**
   * Run `pin` for `key` unless that set is already pinned or a pin for it is
   * running. The key is remembered only when `pin` resolves true; a false or
   * a throw leaves it unpinned, so the next `ensure` (the reconnect) retries.
   */
  async ensure(key: string, pin: () => Promise<boolean>): Promise<void> {
    if (!key || this.pinned.has(key) || this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      if (await pin()) this.pinned.add(key);
    } catch {
      // Not pinned: the next ensure retries.
    } finally {
      this.inFlight.delete(key);
    }
  }
}
