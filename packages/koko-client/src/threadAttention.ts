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
  /** Threads the person marked unread by hand (#50), a subset of `unread`:
   *  a manual mark asks for the reader even when the last turn was silent. */
  manualUnread?: Readonly<Record<string, unknown>>;
  /** The `last_seq` at which the reader waved a blocked or failed thread off; newer events bring it back. */
  attentionDismissals?: Readonly<Record<string, number>>;
  pending?: Readonly<Record<string, ThreadPending>>;
  /** Group threads holding unsettled personal mentions (#443), valued by when the newest landed. A mentioned
   * thread is never folded away (settled, snoozed, older) and leads the lists it joins until the mention is
   * seen or dismissed; it does not change the attention kind, which stays about the thread's own state. */
  mentions?: Readonly<Record<string, string>>;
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

/**
 * Whether a thread reads as unread: an automatic finished-unseen mark, unless
 * the last turn finished silently (#990). The persisted policy is the
 * fallback when live activity is gone (a disconnect, a cold start from a
 * cached list), so a silent turn never resurfaces; a manual mark is the
 * person's own ask and always reads unread. Blocked and failed attention
 * never read this: a request or a failure after a silent turn still asks.
 */
export function isUnread(thread: Thread, signals: AttentionSignals): boolean {
  if (signals.manualUnread?.[thread.id]) return true;
  if (thread.last_turn_attention === "silent") return false;
  return !!signals.unread?.[thread.id];
}

/** Desktop `threadAttentionKind` over a client's unread marks and dismissals. A delegated agent that waits blocks its parent. */
export function attentionKind(thread: Thread, signals: AttentionSignals): AttentionKind | null {
  if (thread.parent_thread_id || thread.subagent || thread.status === "archived") return null;
  const kind: AttentionKind | null =
    thread.status === "awaiting-approval" || signals.pending?.[thread.id]?.child
      ? "blocked"
      : thread.status === "failed"
        ? "failed"
        : thread.status === "idle" && isUnread(thread, signals)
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
    unread: thread.status !== "archived" && isUnread(thread, signals) && !isSnoozed(thread, signals.now ?? Date.now()),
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

/** The manual-mark record attention reads beside `unread` (#990): every device's manual marks by thread. */
export function manualUnreadRecord(manual: readonly { thread_id: string }[] | undefined): Record<string, true> {
  const record: Record<string, true> = {};
  for (const mark of manual ?? []) record[mark.thread_id] = true;
  return record;
}

/** The unread record attention reads: finished-unseen marks plus every device's manual mark (#50). */
export function mergeUnread(
  automatic: Readonly<Record<string, unknown>> | undefined,
  manual: readonly { thread_id: string }[] | undefined,
): Record<string, true> {
  const unread: Record<string, true> = {};
  for (const id of Object.keys(automatic ?? {})) if (automatic?.[id]) unread[id] = true;
  for (const mark of manual ?? []) unread[mark.thread_id] = true;
  return unread;
}

/**
 * The threads one mark-all-as-read sweep clears: unread, awake, and in the
 * caller's scope (`inScope`, e.g. this machine's threads on desktop; absent
 * means every thread listed). Snoozed threads keep their mark so the dot
 * resurfaces when they wake, and children, subagents, and archived threads
 * never carry one. The header control's enabled state reads this same list,
 * so it is dimmed exactly when a sweep would clear nothing.
 */
export function markAllReadTargets<T extends Thread>(
  threads: readonly T[],
  signals: AttentionSignals,
  inScope?: (thread: T) => boolean,
): T[] {
  const now = signals.now ?? Date.now();
  return threads.filter(
    (thread) =>
      isUnread(thread, signals) &&
      !thread.parent_thread_id &&
      !thread.subagent &&
      thread.status !== "archived" &&
      !isSnoozed(thread, now) &&
      (inScope?.(thread) ?? true),
  );
}

/** This device's manual mark on a thread, if it made one. */
export function ownManualMark<T extends { thread_id: string; device_id: string }>(
  manual: readonly T[] | undefined,
  threadId: string,
  deviceId: string,
): T | undefined {
  return manual?.find((mark) => mark.thread_id === threadId && mark.device_id === deviceId);
}

/**
 * Whether "Mark unread" is offered: a thread that waits for input (its own
 * request or a delegated agent's) or errored already asks for the reader,
 * so the action is hidden there. Children and archived threads never take
 * a manual mark.
 */
export function canMarkUnread(thread: Thread, signals: AttentionSignals = {}): boolean {
  if (thread.parent_thread_id || thread.subagent || thread.status === "archived") return false;
  if (thread.status === "awaiting-approval" || thread.status === "failed") return false;
  if (signals.pending?.[thread.id]?.child) return false;
  return true;
}

/** What the below-the-fold pill names: waiting threads first, else unread ones. */
export interface BelowFoldAttention {
  kind: "waiting" | "unread";
  /** Distinct threads below the fold in the named kind. */
  count: number;
  /** The first such thread in list order; the pill scrolls to it. */
  threadId: string;
  /** That thread's title, for naming it in the pill. */
  title: string;
}

/**
 * The pill for attention below the sidebar's fold. `rows` is the visible
 * list in display order with each row's viewport state; only rows below
 * the last visible one count, and a row with no visible anchor (the list
 * has not reported, or the anchor left) names nothing, so the pill cannot
 * stick. One mark per thread: a thread both waiting and unread counts
 * once, as waiting, and any waiting thread below the fold takes
 * precedence over unread ones. A snoozed thread's unread mark stays
 * quiet until it wakes, as its row does; a blocked one still counts.
 * Null when nothing below needs the reader.
 */
export function belowFoldAttention(
  rows: readonly { thread: Thread | null; visible: boolean }[],
  signals: AttentionSignals,
): BelowFoldAttention | null {
  let fold = -1;
  rows.forEach((row, index) => {
    if (row.visible) fold = index;
  });
  if (fold < 0) return null;
  const waiting: Thread[] = [];
  const unread: Thread[] = [];
  const seen = new Set<string>();
  for (const { thread } of rows.slice(fold + 1)) {
    if (!thread || seen.has(thread.id)) continue;
    seen.add(thread.id);
    if (attentionKind(thread, signals) === "blocked") waiting.push(thread);
    else if (thread.status !== "archived" && !thread.parent_thread_id && !thread.subagent && isUnread(thread, signals) && !isSnoozed(thread, signals.now ?? Date.now()))
      unread.push(thread);
  }
  const named = waiting.length ? { kind: "waiting" as const, threads: waiting } : unread.length ? { kind: "unread" as const, threads: unread } : null;
  if (!named) return null;
  const first = named.threads[0]!;
  return { kind: named.kind, count: named.threads.length, threadId: first.id, title: first.title };
}
