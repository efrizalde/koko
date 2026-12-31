// The desktop's side of the daemon edit hold on a queued follow-up
// (`queue.edit_lock`): while a queued edit is open, the row must not
// dispatch, even when the person switches threads and this composer
// unmounts. The hold therefore lives here, keyed by thread and row, not in
// the composer: unmounting keeps it, and only the edit ending (save,
// cancel, the row leaving or changing, the thread archiving) releases it.
// The daemon lease is 600 seconds; renewing every 120 seconds keeps a long
// edit held, and a window that closes without releasing still frees the
// queue when the lease lapses. Pure apart from the injected calls and
// timers, so the hold rules are testable without a window.
import { PendingQueueUnlocks, type QueueEditReceipt } from '../../../../packages/koko-client/src/queueEditLock.ts'

export interface QueuedEditHoldCalls {
  lock(threadId: string, id: string, sessionId: string): Promise<{ queue_version: string }>
  unlock(receipt: QueueEditReceipt): Promise<unknown>
}

interface Hold {
  threadId: string
  id: string
  sessionId: string
  receipt: QueueEditReceipt | null
  /** Fingerprint of the row when editing began; a change elsewhere ends the hold. */
  fingerprint?: string
  attempt: Promise<void> | null
  renew: ReturnType<typeof setInterval>
  retry: ReturnType<typeof setTimeout> | null
}

const unref = (timer: { unref?: () => void }) => timer.unref?.()

export class QueuedEditHolds {
  private holds = new Map<string, Hold>()
  private pendingUnlocks = new PendingQueueUnlocks()
  private unlockRetry: ReturnType<typeof setTimeout> | null = null

  constructor(
    private calls: QueuedEditHoldCalls,
    private renewMs = 120_000,
    private retryMs = 15_000,
    private newSession: () => string = () => crypto.randomUUID(),
  ) {}

  private key(threadId: string, id: string) {
    return `${threadId}:${id}`
  }

  has(threadId: string, id: string): boolean {
    return this.holds.has(this.key(threadId, id))
  }

  /**
   * Take (or keep) the hold for one row. Resolves once the daemon confirms
   * it; rejects on the first failed attempt so a fresh edit never opens
   * unheld. The hold stays wanted after a rejection and retries in the
   * background, which is what a restored edit needs after a restart or a
   * dropped connection; a caller that gives up calls `release`.
   */
  acquire(threadId: string, id: string, fingerprint?: string): Promise<void> {
    const key = this.key(threadId, id)
    let hold = this.holds.get(key)
    if (!hold) {
      hold = {
        threadId,
        id,
        sessionId: this.newSession(),
        receipt: null,
        fingerprint,
        attempt: null,
        renew: setInterval(() => {
          const current = this.holds.get(key)
          if (current) void this.beat(current)
        }, this.renewMs),
        retry: null,
      }
      unref(hold.renew)
      this.holds.set(key, hold)
    } else if (fingerprint) {
      hold.fingerprint = fingerprint
    }
    // Re-acquiring a confirmed hold renews it at once, so returning to the
    // thread after a long absence re-locks before the next renew beat.
    return this.attempt(hold)
  }

  private attempt(hold: Hold): Promise<void> {
    hold.attempt ??= (async () => {
      try {
        const { queue_version } = await this.calls.lock(hold.threadId, hold.id, hold.sessionId)
        hold.receipt = { thread_id: hold.threadId, id: hold.id, session_id: hold.sessionId, queue_version }
      } catch (error) {
        this.scheduleRetry(hold)
        throw error
      } finally {
        hold.attempt = null
      }
    })()
    return hold.attempt
  }

  private scheduleRetry(hold: Hold) {
    if (hold.retry || this.holds.get(this.key(hold.threadId, hold.id)) !== hold) return
    hold.retry = setTimeout(() => {
      hold.retry = null
      void this.beat(hold)
    }, this.retryMs)
    unref(hold.retry)
  }

  /** One renew beat: re-lock a confirmed hold, or retry a wanted one. A failed beat keeps the hold for the next. */
  private async beat(hold: Hold): Promise<void> {
    if (this.holds.get(this.key(hold.threadId, hold.id)) !== hold || hold.attempt) return
    try {
      await this.attempt(hold)
    } catch {
      // Still unreachable or the row is gone: the retry timer and the
      // release paths settle it, never a silent drop of a wanted hold.
    }
  }

  /** End one hold. An unlock that cannot land is resent unlock-only, like the phone's. */
  release(threadId: string, id: string): void {
    const key = this.key(threadId, id)
    const hold = this.holds.get(key)
    if (!hold) return
    this.holds.delete(key)
    clearInterval(hold.renew)
    if (hold.retry) clearTimeout(hold.retry)
    if (hold.attempt) {
      // Released while a lock or renew was still landing: unlock after it
      // settles, so the landing lock cannot resurrect a released hold.
      void hold.attempt.catch(() => {}).then(() => {
        if (hold.receipt) this.unlock(hold.receipt)
      })
    } else if (hold.receipt) {
      this.unlock(hold.receipt)
    }
  }

  releaseThread(threadId: string): void {
    for (const hold of [...this.holds.values()]) {
      if (hold.threadId === threadId) this.release(hold.threadId, hold.id)
    }
  }

  releaseAll(): void {
    for (const hold of [...this.holds.values()]) this.release(hold.threadId, hold.id)
  }

  /** The row changed: when it no longer matches the edit that began here, the hold ends and the edited text stays a draft. */
  noteRowChanged(threadId: string, id: string, fingerprint: string): void {
    const hold = this.holds.get(this.key(threadId, id))
    if (hold?.fingerprint && hold.fingerprint !== fingerprint) this.release(threadId, id)
  }

  private unlock(receipt: QueueEditReceipt): void {
    void this.calls.unlock(receipt).catch(() => {
      this.pendingUnlocks.add(receipt)
      this.scheduleUnlockRetry()
    })
  }

  private scheduleUnlockRetry(): void {
    if (this.unlockRetry || this.pendingUnlocks.size === 0) return
    this.unlockRetry = setTimeout(() => {
      this.unlockRetry = null
      void this.pendingUnlocks
        .flush((receipt) => this.calls.unlock(receipt))
        .then(() => this.scheduleUnlockRetry())
    }, this.retryMs)
    unref(this.unlockRetry)
  }
}
