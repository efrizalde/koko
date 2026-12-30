// The per-message attachment budget, shared by every composer: at most
// twenty attachments and 100 MiB in total, and 50 MiB for one file, the
// daemon's upload limit (`POST /assets` buffers a body whole). It is shown
// before it is hit and enforced when files are added, so a limit never
// arrives as a surprise failure at send time. These caps hold on every route,
// local and LAN included (#53): a bigger file is not uploaded, the agent reads
// it by its path on the computer the chat runs on.

import { problemOf } from "./problem.ts";

export const MAX_ATTACHMENTS_PER_MESSAGE = 20;
export const MAX_ATTACHMENT_BYTES_PER_MESSAGE = 100 * 1024 * 1024;
/** One file, as the daemon's upload route takes it. */
export const MAX_ATTACHMENT_FILE_BYTES = 50 * 1024 * 1024;

/**
 * The most attachment bytes a send queued in the outbox for an away machine may carry: the per-file
 * upload limit again, which the daemon enforces when it stores the queued send. A new chat over it
 * is held in the app instead (desktop `composer/heldChat.ts`), never refused outright.
 */
export const MAX_QUEUED_ATTACHMENT_BYTES = MAX_ATTACHMENT_FILE_BYTES;

/** One attachment part of a message, as the budget counts it. */
export interface AttachmentPartLike {
  type: string;
  asset_id?: string;
  size?: number;
}

/** A message's attachment bytes, each distinct attachment counted once however often it is named. */
export function distinctAttachmentBytes(parts: readonly AttachmentPartLike[]): number {
  const seen = new Set<string>();
  let total = 0;
  for (const part of parts) {
    if (part.type !== "attachment" || !part.asset_id || seen.has(part.asset_id)) continue;
    seen.add(part.asset_id);
    total += part.size ?? 0;
  }
  return total;
}

/** Whether a message's attachments are too large for a queued send, so an away target holds it in the app. */
export const exceedsQueuedAttachmentLimit = (parts: readonly AttachmentPartLike[]): boolean =>
  distinctAttachmentBytes(parts) > MAX_QUEUED_ATTACHMENT_BYTES;

/**
 * Whether an `outbox.enqueue` refusal is the queued-attachment limit: the daemon's problem names the
 * attachments, or (an older daemon) its sentence names the queued limit. Any other refusal is not held.
 */
export function isQueuedAttachmentRefusal(error: unknown): boolean {
  const problem = problemOf(error);
  if (problem?.subject === "attachments" && /too many attachments to queue/i.test(problem.title ?? "")) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /queued for an away machine can carry up to/i.test(message);
}

export interface BudgetUsage {
  count: number;
  bytes: number;
}

export const budgetUsage = (attachments: readonly { size?: number }[]): BudgetUsage => ({
  count: attachments.length,
  bytes: attachments.reduce((sum, a) => sum + (a.size ?? 0), 0),
});

export type BudgetVerdict = { ok: true } | { ok: false; reason: string };

/** Whether `adding` (count and bytes about to join the draft) fits the budget beside what is already attached. One file
 *  (`count` 1, as every composer adds them) over the upload limit is refused here, before it is read or uploaded. */
export function checkBudget(current: BudgetUsage, adding: BudgetUsage): BudgetVerdict {
  if (adding.count === 1 && adding.bytes > MAX_ATTACHMENT_FILE_BYTES) {
    return { ok: false, reason: `One file can be at most ${formatBudgetBytes(MAX_ATTACHMENT_FILE_BYTES)}. For a bigger file, give the agent its path on the computer this chat runs on.` };
  }
  if (current.count + adding.count > MAX_ATTACHMENTS_PER_MESSAGE) {
    return { ok: false, reason: `A message can carry at most ${MAX_ATTACHMENTS_PER_MESSAGE} attachments. Remove one to add another.` };
  }
  if (current.bytes + adding.bytes > MAX_ATTACHMENT_BYTES_PER_MESSAGE) {
    return { ok: false, reason: `Attachments can total at most ${formatBudgetBytes(MAX_ATTACHMENT_BYTES_PER_MESSAGE)} per message. Remove one to add another.` };
  }
  return { ok: true };
}

/** `12 MB` / `1.5 MB` / `48 KB`: the budget's own words, shared by the display and the refusal. */
export function formatBudgetBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  // A size that rounds up to 1024 KB reads as 1.0 MB, never "1024 KB".
  if (bytes < 1023.5 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1023.5 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

/** The composer's budget line: `3/20 · 12 MB/100 MB`. */
export const budgetLabel = (usage: BudgetUsage): string =>
  `${usage.count}/${MAX_ATTACHMENTS_PER_MESSAGE} · ${formatBudgetBytes(usage.bytes)}/${formatBudgetBytes(MAX_ATTACHMENT_BYTES_PER_MESSAGE)}`;
