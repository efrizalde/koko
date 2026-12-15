// What makes a thread row ask for the reader: a waiting request, a failed turn, a finished one not yet seen.
// The rules the desktop and GPUIX sidebars share (`threadAttentionKind`), over plain records so the mobile list uses them too.
import { isSnoozed } from "./snooze.ts";
import type { PendingRequestKind, Thread, ThreadActivitySummary } from "./types.ts";

export type AttentionKind = "blocked" | "failed" | "done";

/**
 * How long a failed thread keeps claiming attention: four hours from its last activity, which for a thread nobody has
 * touched since is the failure itself (viewing never moves it). Past the bound the attention claim expires; the thread,
 * its failed state and its history stay exactly as they are. Blocked and finished-unseen attention never expire.
 */
export const FAILED_ATTENTION_TTL_MS = 4 * 60 * 60 * 1000;

/** A thread's waiting requests: its own oldest one, and the strongest of its delegated agents' (a question outranks an approval). */
export interface ThreadPending {
  own?: PendingRequestKind;
  child?: PendingRequestKind;
}

/** What a client keeps per thread to answer "does this row need me". Every field is optional: no marks, no attention beyond status. */
export interface AttentionSignals {
  /** Threads whose turn finished while the reader looked elsewhere. */
  unread?: Readonly<Record<string, unknown>>;
  /** The `last_seq` at which the reader waved a blocked or failed thread off; newer events bring it back. */
  attentionDismissals?: Readonly<Record<string, number>>;
  pending?: Readonly<Record<string, ThreadPending>>;
  /** The clock failed-thread expiry is judged against (ms epoch). Absent: the wall clock. Live surfaces pass a ticking value so markers clear without a restart. */
  now?: number;
}

export interface ThreadAttention {
  /** What the row's dot says, or null when the thread asks for nothing (children, subagents and archived threads never do). */
  kind: AttentionKind | null;
  /** "Needs input" / "Pending approval" for a waiting request, on parents too; null when nothing waits. */
  badge: string | null;
  /** A finished turn the reader has not seen. */
  unread: boolean;
}

/** `pending` of one activity summary (`threads.list` activity), or null when nothing waits. */
export function pendingOf(summary: Pick<ThreadActivitySummary, "pending_request" | "pending_child_request">): ThreadPending | null {
  if (!summary.pending_request && !summary.pending_child_request) return null;
  return {
    ...(summary.pending_request ? { own: summary.pending_request } : {}),
    ...(summary.pending_child_request ? { child: summary.pending_child_request } : {}),
  };
}

/**
 * The badge of a row that waits on the reader: "Needs input" for a question (its own, or a delegated agent's), "Pending
 * approval" for an approval. A thread's own request comes first; an older daemon without kinds still says "Pending".
 */
export function pendingBadge(status: Thread["status"], pending: ThreadPending | undefined): string | null {
  if (status === "awaiting-approval") return !pending?.own ? "Pending" : pending.own === "question" ? "Needs input" : "Pending approval";
  if (pending?.child) return pending.child === "question" ? "Needs input" : "Pending approval";
  return null;
}

/** When a failed thread's attention claim runs out (ms epoch), or null when its last activity carries no readable time. */
function failedAttentionExpiresAt(thread: Thread): number | null {
  const at = Date.parse(thread.updated_at);
  return Number.isNaN(at) ? null : at + FAILED_ATTENTION_TTL_MS;
}

/** Desktop `threadAttentionKind` over a client's unread marks and dismissals. A delegated agent that waits blocks its parent. */
export function attentionKind(thread: Thread, signals: AttentionSignals): AttentionKind | null {
  if (thread.parent_thread_id || thread.subagent || thread.status === "archived") return null;
  const kind: AttentionKind | null =
    thread.status === "awaiting-approval" || signals.pending?.[thread.id]?.child
      ? "blocked"
      : thread.status === "failed"
        ? "failed"
        : thread.status === "idle" && signals.unread?.[thread.id]
          ? "done"
          : null;
  if (!kind) return null;
  // A snoozed thread claims no attention until it wakes; a blocked one still
  // does, since the daemon wakes it for the request and it must never wait
  // silently behind the snooze in the meantime.
  if (kind !== "blocked" && isSnoozed(thread, signals.now ?? Date.now())) return null;
  // A failure nobody acted on for the whole bound has been triaged by neglect: its claim expires, quietly. Blocked
  // and finished-unseen claims never expire, and an unreadable timestamp keeps the claim rather than dropping it.
  if (kind === "failed") {
    const expiresAt = failedAttentionExpiresAt(thread);
    if (expiresAt !== null && (signals.now ?? Date.now()) >= expiresAt) return null;
  }
  const dismissed = signals.attentionDismissals?.[thread.id];
  if (kind !== "done" && dismissed !== undefined && thread.last_seq <= dismissed) return null;
  return kind;
}

/**
 * The next instant (ms epoch) at which a currently counted failed thread stops claiming attention, or null when no
 * failed claim is pending expiry. Live surfaces wake at that instant so the marker clears in open lists.
 */
export function nextFailedAttentionExpiry(threads: readonly Thread[], signals: AttentionSignals): number | null {
  let next: number | null = null;
  for (const thread of threads) {
    if (attentionKind(thread, signals) !== "failed") continue;
    const expiresAt = failedAttentionExpiresAt(thread);
    if (expiresAt !== null && (next === null || expiresAt < next)) next = expiresAt;
  }
  return next;
}

/** Everything a thread row shows about needing the reader. */
export function threadAttention(thread: Thread, signals: AttentionSignals): ThreadAttention {
  return {
    kind: attentionKind(thread, signals),
    badge: pendingBadge(thread.status, signals.pending?.[thread.id]),
    unread: thread.status !== "archived" && !!signals.unread?.[thread.id] && !isSnoozed(thread, signals.now ?? Date.now()),
  };
}

/** Lower is more urgent. */
export const ATTENTION_RANK: Record<AttentionKind, number> = { blocked: 0, failed: 1, done: 2 };

/** Every thread that needs attention, most urgent first, then most recently updated (`selectAttentionItems`). */
export function attentionItems(threads: readonly Thread[], signals: AttentionSignals): { thread: Thread; kind: AttentionKind }[] {
  const items: { thread: Thread; kind: AttentionKind }[] = [];
  for (const thread of threads) {
    const kind = attentionKind(thread, signals);
    if (kind) items.push({ thread, kind });
  }
  return items.sort((a, b) => ATTENTION_RANK[a.kind] - ATTENTION_RANK[b.kind] || b.thread.updated_at.localeCompare(a.thread.updated_at));
}

/**
 * The next thread needing attention after `currentId`, in `attentionItems` order, wrapping around: each qualifying
 * thread is visited once per cycle. A current thread outside the list starts the cycle at its head; a list holding only
 * the current thread returns it, so the shortcut settles where it is. Null when nothing needs attention. Dismissed
 * threads are absent from `items` (their dismissal still covers their events), so cycling never re-flags one.
 */
export function nextAttentionThread(items: readonly { thread: Thread }[], currentId: string | null): Thread | null {
  if (!items.length) return null;
  const at = items.findIndex((item) => item.thread.id === currentId);
  return items[at < 0 ? 0 : (at + 1) % items.length]!.thread;
}

/**
 * The signals after marking a thread unread: the unread mark is set, and any attention dismissal for it is lifted, so a
 * waved-off blocked or failed thread asks again and a finished one reads as done-unseen. Pure: the caller stores the
 * result wherever it keeps its marks.
 */
export function markUnreadSignals(signals: AttentionSignals, threadId: string): { unread: Record<string, true>; attentionDismissals: Record<string, number> } {
  const attentionDismissals = { ...signals.attentionDismissals };
  delete attentionDismissals[threadId];
  const unread: Record<string, true> = {};
  for (const id of Object.keys(signals.unread ?? {})) unread[id] = true;
  unread[threadId] = true;
  return { unread, attentionDismissals };
}
