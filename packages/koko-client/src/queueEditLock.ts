// Edit locks on queued follow-ups. Opening the editor takes a lock so the
// message cannot send half-edited; leaving the editor releases it. When the
// connection drops after the lock was confirmed and the unlock never lands,
// the receipt waits here and only the unlock is resent on reconnect or
// foreground return, never the save and never a send. The daemon accepts
// the resend only when the device, thread, session, and queue version still
// match a live holder, so a stale receipt cannot release another device's
// edit in progress. Pure, so the resend rules are testable without a phone.
import type { QueueEditReceipt } from "./types.ts";

export type { QueueEditReceipt };

/** Unlocks confirmed by the daemon but not yet acknowledged as released. */
export class PendingQueueUnlocks {
  private receipts = new Map<string, QueueEditReceipt>();
  private flushing: Promise<void> | null = null;

  /** Remember a receipt whose unlock did not land. One entry per session. */
  add(receipt: QueueEditReceipt): void {
    this.receipts.set(receipt.session_id, receipt);
  }

  get size(): number {
    return this.receipts.size;
  }

  /**
   * Resend each pending unlock once through `send`. Any answer from the
   * daemon settles the receipt, released or stale; only a failed call
   * (the connection is still down) keeps it for the next reconnect or
   * foreground return. Overlapping flushes share one pass, so a reconnect
   * and a foreground return together never send an unlock twice at once.
   */
  flush(send: (receipt: QueueEditReceipt) => Promise<unknown>): Promise<void> {
    this.flushing ??= (async () => {
      for (const receipt of [...this.receipts.values()]) {
        try {
          await send(receipt);
          this.receipts.delete(receipt.session_id);
        } catch {
          // Still unreachable: keep the receipt, try the next one.
        }
      }
    })().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }
}
