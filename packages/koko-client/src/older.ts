// The Settled group at the bottom of each project's thread list. The daemon decides which threads are settled
// (`Thread.older_at`, `crates/koko-daemon/src/orchestrator/older.rs`): settled by hand, or auto-settled after
// the inactivity setting. A client only knows what its reader has seen, so a thread that asks for the reader
// (unread, failed, waiting) stays in the main list until that is dealt with. GPUIX and mobile both group
// with these rules.
import { attentionKind, type AttentionSignals } from "./threadAttention.ts";
import type { ArchiveSettledAfter, OlderAfter, Thread } from "./types.ts";

/** Whether a listed thread belongs in its project's Settled group. */
export function inOlder(thread: Thread, signals: AttentionSignals = {}): boolean {
  if (!thread.older_at || thread.pinned || thread.keep_out_of_older) return false;
  if (thread.status !== "idle" && thread.status !== "failed") return false;
  if (signals.pending?.[thread.id]) return false;
  // A personal mention the reader has not seen keeps its group in the main list (#443).
  if (signals.mentions?.[thread.id]) return false;
  return attentionKind(thread, signals) === null;
}

/** A project's threads split into the main list and the Settled group, each in the order given. */
export function splitOlder<T extends Thread>(threads: readonly T[], signals: AttentionSignals = {}): { recent: T[]; older: T[] } {
  const recent: T[] = [];
  const older: T[] = [];
  for (const thread of threads) (inOlder(thread, signals) ? older : recent).push(thread);
  return { recent, older };
}

/** The choices of "Auto-settle inactive threads", in menu order. */
export const OLDER_AFTER_CHOICES: readonly { value: OlderAfter; label: string }[] = [
  { value: "never", label: "Never" },
  { value: "thirty_minutes", label: "30 minutes" },
  { value: "two_hours", label: "2 hours" },
  { value: "one_day", label: "1 day" },
  { value: "three_days", label: "3 days" },
  { value: "seven_days", label: "7 days" },
  { value: "thirty_days", label: "30 days" },
];

/** The setting's value, with the daemon's default when a settings document leaves it out. */
export const olderAfter = (settings: { older_after?: OlderAfter | null } | null | undefined): OlderAfter =>
  settings?.older_after ?? "seven_days";

/** The choices of "Archive settled threads", in menu order. */
export const ARCHIVE_SETTLED_AFTER_CHOICES: readonly { value: ArchiveSettledAfter; label: string }[] = [
  { value: "never", label: "Never" },
  { value: "seven_days", label: "After 7 days settled" },
  { value: "thirty_days", label: "After 30 days settled" },
  { value: "ninety_days", label: "After 90 days settled" },
];

/** The setting's value, with the daemon's default when a settings document leaves it out. */
export const archiveSettledAfter = (
  settings: { archive_settled_after?: ArchiveSettledAfter | null } | null | undefined,
): ArchiveSettledAfter => settings?.archive_settled_after ?? "never";
