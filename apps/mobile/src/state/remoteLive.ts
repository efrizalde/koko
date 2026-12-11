// Keeps every live machine's thread rows current on mobile, not only the machine whose
// thread was opened (#242). Pure decisions live here; `runtime.ts` owns the subscriptions
// and applies them. Mirrors the desktop handler (`apps/gpuix/src/nav/remoteLive.ts`):
//
// - `thread_created` / `thread_updated` patch the machine's listed rows in the set, so
//   Home's Running count and thread rows reflect agents on other machines at once;
// - `thread_archived` removes the row;
// - activity-bearing events (turns, runtime tasks, approvals) ask for one debounced
//   lists re-read of that machine, because the activity summaries Home counts come
//   with `threads.list`, not with events;
// - subscriptions follow the live machine set: one per live non-primary machine,
//   stopped when a machine leaves or goes away, resumed when it returns.
import type { MachineId, Thread, ThreadEvent } from "../../../../packages/koko-client/src/types";

/** The list effect of one remote event: patch a row, remove a row, and/or re-read activity. */
export interface RemoteListAction {
  /** `thread_created` / `thread_updated`: the row to put in the machine's list. */
  patch?: Thread;
  /** `thread_archived`: the row to take out of the machine's list. */
  removeId?: string;
  /** The machine's activity summaries may have changed; re-read its lists (debounced by the caller). */
  refreshActivity: boolean;
}

const ACTIVITY_KINDS = new Set([
  "turn_started",
  "turn_completed",
  "turn_failed",
  "runtime_task_started",
  "runtime_task_updated",
  "runtime_task_completed",
  "approval_requested",
  "approval_resolved",
  "user_input_requested",
]);

/** What one event from another machine means for that machine's listed rows. */
export function remoteListAction(event: ThreadEvent): RemoteListAction {
  switch (event.kind) {
    case "thread_created":
    case "thread_updated":
      // A new or changed row also needs its activity summary, or Home cannot count it as running.
      return { patch: event.thread, refreshActivity: true };
    case "thread_archived":
      // Activity for a removed row is filtered out with the row; no re-read needed.
      return { removeId: event.thread_id, refreshActivity: false };
    default:
      return { refreshActivity: ACTIVITY_KINDS.has(event.kind) };
  }
}

/** The slice of the machine set the list actions write to (`MachineSet` in koko-client). */
export interface RemoteListSink {
  patchThread(machineId: MachineId, thread: Thread): boolean;
  removeThread(machineId: MachineId, threadId: string): boolean;
}

/**
 * Apply one remote event to the machine's listed rows. Stale or repeated events change
 * nothing: the set refuses a patch older than the listed row, and removing an absent
 * row is a no-op. Returns whether the lists changed and whether activity should re-read.
 */
export function applyRemoteListEvent(
  sink: RemoteListSink,
  machineId: MachineId,
  event: ThreadEvent,
): { changed: boolean; refreshActivity: boolean } {
  const action = remoteListAction(event);
  let changed = false;
  if (action.patch) changed = sink.patchThread(machineId, action.patch);
  if (action.removeId) changed = sink.removeThread(machineId, action.removeId);
  return { changed, refreshActivity: action.refreshActivity };
}

/**
 * Which subscriptions to start and stop so exactly the live non-primary machines are
 * followed: subscribe the live machines not yet subscribed, unsubscribe the subscribed
 * machines no longer live (away, left, or become the primary). One subscription per
 * machine, so away/return cycles cannot duplicate or leak.
 */
export function subscriptionDiff(
  live: Iterable<MachineId>,
  subscribed: Iterable<MachineId>,
): { subscribe: MachineId[]; unsubscribe: MachineId[] } {
  const liveSet = new Set(live);
  const subscribedSet = new Set(subscribed);
  return {
    subscribe: [...liveSet].filter((id) => !subscribedSet.has(id)),
    unsubscribe: [...subscribedSet].filter((id) => !liveSet.has(id)),
  };
}
