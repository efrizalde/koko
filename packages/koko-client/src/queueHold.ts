// Paused queued follow-ups: when the latest turn stops, fails, or hits a
// usage limit, the daemon pauses the queue (`queue.list`'s `holds`) until
// the person resumes it, sends manually, or empties it. Pure wording and
// lookup, so desktop and mobile name the same pause the same way; the
// daemon owns the hold itself and clients only render it.
import type { QueueHold, QueueHoldReason, ThreadId } from "./types.ts";

/** The pause on `threadId`'s queue, if the daemon reported one. */
export function queueHoldFor(holds: readonly QueueHold[] | undefined, threadId: ThreadId): QueueHold | null {
  return holds?.find((hold) => hold.thread_id === threadId) ?? null;
}

/** The short pause label beside the queue's name. */
export function queueHoldLabel(reason: QueueHoldReason): string {
  switch (reason) {
    case "stopped":
      return "Paused · turn stopped";
    case "failed":
      return "Paused · turn failed";
    case "usage_limit":
      return "Paused · usage limit";
  }
}

/** The full pause sentence, where a surface has room for it. */
export function queueHoldNotice(reason: QueueHoldReason): string {
  switch (reason) {
    case "stopped":
      return "Paused because the turn was stopped. Resume to send in order.";
    case "failed":
      return "Paused because the turn failed. Resume to send in order.";
    case "usage_limit":
      return "Paused because the usage limit was hit. Resume to send in order.";
  }
}
