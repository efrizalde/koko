// Merging adjacent queued follow-ups into one message: a follow-up folds
// into the one directly before it, keeping the first row's place. Pure, so
// desktop and mobile resolve a merge the same way and converge on the
// daemon's refusal the same way: a merge whose rows vanished, stopped being
// adjacent, crossed the follow-up already sending, or do not belong
// together (a relayed source, different dispatch settings) refuses with a
// typed problem, and the client re-reads the queue. The daemon owns the
// merged message itself; clients only name the two rows.
import { problemOf } from "./problem.ts";
import {
  QUEUE_MERGE_BOUNDARY_SUBJECT,
  QUEUE_MERGE_EDITING_SUBJECT,
  QUEUE_MERGE_GONE_SUBJECT,
  QUEUE_MERGE_INCOMPATIBLE_SUBJECT,
  QUEUE_MERGE_STALE_SUBJECT,
} from "./problems.ts";
import type { ContentPart, MessageId, QueuedMessage } from "./types.ts";
import { exceedsGraphemes, graphemePrefix } from "./text.ts";

/** The follow-up directly before `id`, or null when it is first (or not queued). */
export function previousQueuedId(items: readonly QueuedMessage[], id: MessageId): MessageId | null {
  const at = items.findIndex((item) => item.id === id);
  return at > 0 ? items[at - 1]!.id : null;
}

/** A relayed thread message, a delegated-results batch, or a Koko-added row
 * carries delivery semantics of its own and never folds into a neighbor;
 * the daemon refuses the same sources. */
export function isMergeableQueued(item: QueuedMessage): boolean {
  return !item.message.parts.some(
    (part) => part.type === "thread_message" || part.type === "agent_results" || part.type === "system_row",
  );
}

/** Whether `id` can merge into the follow-up before it (drives the disabled
 * state of merge actions; the daemon re-validates order, locks, source, and
 * dispatch settings before applying). */
export function canMergeQueued(items: readonly QueuedMessage[], id: MessageId): boolean {
  const at = items.findIndex((item) => item.id === id);
  // Rows whose paused states differ never merge: a merge must not
  // unpause a paused follow-up or pause an unpaused one.
  return at > 0 && !!items[at - 1]!.paused === !!items[at]!.paused && isMergeableQueued(items[at - 1]!) && isMergeableQueued(items[at]!);
}

const isAttachment = (part: ContentPart) => part.type === "attachment" || part.type === "image" || part.type === "media";
const hasText = (parts: readonly ContentPart[]) => parts.some((part) => part.type === "text" && part.text.trim());

/** One line naming a part in a confirmed merge order. */
function partLabel(part: ContentPart): string | null {
  switch (part.type) {
    case "text": {
      const line = part.text.trim().split("\n")[0]?.trim();
      // Shorten by character, never through one: a joined emoji at the
      // cut stays whole instead of breaking into half a glyph.
      return line ? `Text: ${exceedsGraphemes(line, 60) ? `${graphemePrefix(line, 57)}…` : line}` : null;
    }
    case "attachment":
      return part.media_type.startsWith("image/") ? `Image: ${part.name}` : `File: ${part.name}`;
    case "image":
    case "media":
      return "Image";
    case "file_mention":
      return `File: ${part.path}`;
    default:
      return null;
  }
}

/**
 * The order a merge will send in, when the person must confirm it first:
 * editing the merged message would change which paragraph an attachment
 * belongs to. That is when an attachment sits before text in its own
 * message (an edit joins the text first and the attachments follow), when
 * the first message is attachments with no text before them and the later
 * message carries the text they would move behind, or when the later
 * message opens with an attachment (it would land on the first message's
 * last paragraph). Null when the merge needs no confirmation: attachments
 * keep their paragraph either way. The labels name body, images, and
 * files in the exact order the daemon will keep.
 */
export function mergeConfirmation(items: readonly QueuedMessage[], id: MessageId): { order: string[] } | null {
  const at = items.findIndex((item) => item.id === id);
  if (at <= 0) return null;
  const first = items[at - 1]!.message.parts;
  const second = items[at]!.message.parts;
  const interleaved = (parts: readonly ContentPart[]) =>
    parts.some((part, index) => isAttachment(part) && hasText(parts.slice(index + 1)));
  const opensWithAttachment = second.length > 0 && isAttachment(second[0]!) && hasText(first);
  const attachmentBeforeLaterText =
    hasText(second) && first.some((part, index) => isAttachment(part) && !hasText(first.slice(0, index)));
  if (!interleaved(first) && !interleaved(second) && !opensWithAttachment && !attachmentBeforeLaterText) return null;
  const order = [...first, ...second].map(partLabel).filter((label): label is string => label !== null);
  return order.length ? { order } : null;
}

/** A refused merge the client resolves by re-reading the queue. */
export function isQueueMergeRefusal(error: unknown): boolean {
  const subject = problemOf(error)?.subject;
  return (
    subject === QUEUE_MERGE_GONE_SUBJECT ||
    subject === QUEUE_MERGE_STALE_SUBJECT ||
    subject === QUEUE_MERGE_BOUNDARY_SUBJECT ||
    subject === QUEUE_MERGE_INCOMPATIBLE_SUBJECT ||
    subject === QUEUE_MERGE_EDITING_SUBJECT
  );
}

/**
 * Whether a queued follow-up can be cancelled (removed) right now. A stuck
 * edit lock never blocks it: cancelling clears the message and the lock, so
 * later queued messages proceed in order. Busy, read-only, and
 * actively-steering states still block it, and a message that already sent
 * is no longer cancellable.
 */
export function canCancelQueued(state: {
  sent?: boolean;
  editLocked?: boolean;
  busy?: boolean;
  readOnly?: boolean;
  steering?: boolean;
}): boolean {
  return !state.sent && !state.busy && !state.readOnly && !state.steering;
}
