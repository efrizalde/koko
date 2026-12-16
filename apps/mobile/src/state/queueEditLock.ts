// The phone's side of queued-message edit locks: a confirmed lock whose
// unlock hit a dropped connection is resent, unlock only, when the
// subscription comes back (reconnect) or the app returns to the foreground.
// A slow retry covers a thread whose own machine reconnects while the
// primary connection stays up. The save and the send are never replayed.
import { AppState } from "react-native";
import { PendingQueueUnlocks, type QueueEditReceipt } from "../../../../packages/koko-client/src/queueEditLock";
import { onSubscriptionReady, rpc } from "./runtime";

const pending = new PendingQueueUnlocks();
let retry: ReturnType<typeof setTimeout> | null = null;

function scheduleRetry() {
  if (retry || pending.size === 0) return;
  retry = setTimeout(() => {
    retry = null;
    void flushPendingQueueUnlocks();
  }, 15_000);
}

/** Resend every pending unlock once; failures stay pending for the next trigger. */
export async function flushPendingQueueUnlocks(): Promise<void> {
  await pending.flush((receipt) => rpc("queue.edit_unlock", receipt));
  scheduleRetry();
}

/**
 * Release a confirmed edit lock. When the call itself fails, the receipt
 * stays pending and only the unlock is resent later; the caller has
 * already left the editor and nothing else is replayed.
 */
export async function releaseQueueEdit(receipt: QueueEditReceipt): Promise<void> {
  if (!receipt.queue_version) return;
  try {
    await rpc("queue.edit_unlock", receipt);
  } catch {
    pending.add(receipt);
    scheduleRetry();
  }
}

onSubscriptionReady(() => void flushPendingQueueUnlocks());
AppState.addEventListener("change", (next) => {
  if (next === "active") void flushPendingQueueUnlocks();
});
