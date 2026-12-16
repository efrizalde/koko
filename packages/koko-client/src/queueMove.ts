// Reordering queued follow-ups: one position per move, anchored on the
// neighbor being crossed. Pure, so desktop and mobile resolve a move the
// same way and converge on the daemon's refusal the same way: a move whose
// anchor vanished, stopped being adjacent, or is already sending refuses
// with a typed problem, and the client re-reads the queue.
import { problemOf } from "./problem.ts";
import { QUEUE_ANCHOR_GONE_SUBJECT, QUEUE_ANCHOR_STALE_SUBJECT, QUEUE_BOUNDARY_SUBJECT, QUEUE_EDITING_SUBJECT } from "./problems.ts";
import type { MessageId, QueuedMessage } from "./types.ts";

export type QueueMoveDirection = "up" | "down";

/** The neighbor a move crosses, or null when the row already sits at that end (or is not queued). */
export function queueMoveAnchor(items: readonly QueuedMessage[], id: MessageId, direction: QueueMoveDirection): MessageId | null {
  const at = items.findIndex((item) => item.id === id);
  if (at < 0) return null;
  const neighbor = direction === "up" ? items[at - 1] : items[at + 1];
  return neighbor?.id ?? null;
}

/** Whether a move in `direction` exists for the row (drives the disabled state of move actions). */
export const canMoveQueued = (items: readonly QueuedMessage[], id: MessageId, direction: QueueMoveDirection) =>
  queueMoveAnchor(items, id, direction) !== null;

/**
 * The queue after swapping the two rows, for optimistic display and for
 * applying a `message_queue_moved` event. Returns the input unchanged when
 * either row is missing or they are not neighbors: the daemon's order is
 * the truth, and a list that disagrees re-reads instead of guessing.
 */
export function applyQueueMove(items: readonly QueuedMessage[], id: MessageId, anchorId: MessageId): QueuedMessage[] {
  const at = items.findIndex((item) => item.id === id);
  const anchorAt = items.findIndex((item) => item.id === anchorId);
  if (at < 0 || anchorAt < 0 || Math.abs(at - anchorAt) !== 1) return [...items];
  const next = [...items];
  [next[at], next[anchorAt]] = [next[anchorAt], next[at]];
  return next;
}

/** A refused move the client resolves by re-reading the queue (gone, stale, or boundary). */
export function isQueueMoveRefusal(error: unknown): boolean {
  const subject = problemOf(error)?.subject;
  return subject === QUEUE_ANCHOR_GONE_SUBJECT || subject === QUEUE_ANCHOR_STALE_SUBJECT || subject === QUEUE_BOUNDARY_SUBJECT || subject === QUEUE_EDITING_SUBJECT;
}
