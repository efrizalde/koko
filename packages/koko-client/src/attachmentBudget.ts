// The per-message attachment budget, shared by every composer: at most
// twenty attachments and 100 MiB in total. One file is capped at 50 MiB by
// the daemon's upload route; this budget is what a single message may carry,
// shown before it is hit and enforced when files are added, so a limit never
// arrives as a surprise failure at send time.

export const MAX_ATTACHMENTS_PER_MESSAGE = 20;
export const MAX_ATTACHMENT_BYTES_PER_MESSAGE = 100 * 1024 * 1024;

export interface BudgetUsage {
  count: number;
  bytes: number;
}

export const budgetUsage = (attachments: readonly { size?: number }[]): BudgetUsage => ({
  count: attachments.length,
  bytes: attachments.reduce((sum, a) => sum + (a.size ?? 0), 0),
});

export type BudgetVerdict = { ok: true } | { ok: false; reason: string };

/** Whether `adding` (count and bytes about to join the draft) fits the budget beside what is already attached. */
export function checkBudget(current: BudgetUsage, adding: BudgetUsage): BudgetVerdict {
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
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

/** The composer's budget line: `3/20 · 12 MB/100 MB`. */
export const budgetLabel = (usage: BudgetUsage): string =>
  `${usage.count}/${MAX_ATTACHMENTS_PER_MESSAGE} · ${formatBudgetBytes(usage.bytes)}/${formatBudgetBytes(MAX_ATTACHMENT_BYTES_PER_MESSAGE)}`;
