// Paused queued follow-ups: when the latest turn stops, fails, or hits a
// usage limit, the daemon pauses the queue (`queue.list`'s `holds`) until
// the person resumes it, sends manually, or empties it. Pure wording and
// lookup, so desktop and mobile name the same pause the same way; the
// daemon owns the hold itself and clients only render it.
import type { QueueHold, QueueHoldReason, QueuedMessage, ThreadId } from "./types.ts";

/** The pause on `threadId`'s queue, if the daemon reported one. */
export function queueHoldFor(holds: readonly QueueHold[] | undefined, threadId: ThreadId): QueueHold | null {
  return holds?.find((hold) => hold.thread_id === threadId) ?? null;
}

/**
 * Whether a thread event can change the daemon's hold, so a client that
 * renders it should re-read the queue: a settled turn may pause it, a
 * started or resumed turn supersedes the settlement that paused it (a
 * manual send, or a resume dispatching), a newly queued follow-up may
 * join a queue the daemon already holds, and a removal may empty it.
 */
export function queueHoldMayChange(kind: string): boolean {
  return (
    kind === "turn_completed" ||
    kind === "turn_failed" ||
    kind === "turn_started" ||
    kind === "turn_resumed" ||
    kind === "message_queued" ||
    kind === "message_removed"
  );
}

/** How many of these follow-ups are paused on their own. */
export function queuedPausedCount(items: readonly QueuedMessage[]): number {
  return items.filter((item) => item.paused).length;
}

/**
 * The queue in one line, for a tray summary or a capsule: "3 queued",
 * "3 queued · 1 paused" when some wait on their own, and "3 queued ·
 * paused" when nothing can dispatch (every row paused, or the whole
 * queue held after a stopped, failed, or limited turn).
 */
export function queuedSummary(count: number, pausedCount = 0, holdPaused = false): string {
  if (count > 0 && (holdPaused || pausedCount >= count)) return `${count} queued · paused`;
  if (pausedCount > 0) return `${count} queued · ${pausedCount} paused`;
  return `${count} queued`;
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
