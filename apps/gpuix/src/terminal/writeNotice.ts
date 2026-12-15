// One notice per terminal write outage (#495): typing into a dead connection fails on every
// keystroke, and a toast per failure would stack. The first failure of an outage notifies;
// repeats stay quiet until a write succeeds or the connection is live again, which re-arms it
// so the next outage notifies again.

export interface WriteNotice {
  /** A write failed: notify unless this outage already did. */
  failed(error: unknown): void
  /** A write succeeded, or the connection is live again: the next failure notifies. */
  recovered(): void
}

export function createWriteNotice(notify: (error: unknown) => void): WriteNotice {
  let notified = false
  return {
    failed: (error) => { if (notified) return; notified = true; notify(error) },
    recovered: () => { notified = false },
  }
}
