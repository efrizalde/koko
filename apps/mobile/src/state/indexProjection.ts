import type {
  ApprovalRequest,
  QueuedMessage,
  Thread,
  ThreadEvent,
} from "../../../../packages/koko-client/src/types.ts";
export interface ThreadIndex {
  threads: Thread[];
  approvals: ApprovalRequest[];
  queue: QueuedMessage[];
}
/** Fold live control events over index snapshots as well as the current screen.
 * Text deltas intentionally do no work here: background threads don't render text.
 */
export function applyIndexEvent<S extends ThreadIndex>(
  state: S,
  event: ThreadEvent,
): S {
  switch (event.kind) {
    case "thread_created":
    case "thread_updated": {
      // Subagent and delegated threads are reached from their parent, never listed.
      if (event.thread.subagent || event.thread.delegation) return state;
      // A record thread only audits tool calls another machine made here: never listed, and a live
      // event removes it if some path listed it. Its approval cards still surface below.
      if (event.thread.inbound) {
        return state.threads.some((t) => t.id === event.thread.id)
          ? { ...state, threads: state.threads.filter((t) => t.id !== event.thread.id) }
          : state;
      }
      const current = state.threads.find((t) => t.id === event.thread.id);
      if (current && current.last_seq > event.seq) return state;
      return {
        ...state,
        threads: [
          event.thread,
          ...state.threads.filter((t) => t.id !== event.thread.id),
        ],
      };
    }
    case "thread_archived": {
      // A replayed archive older than the listed row is stale: the thread
      // lives again past it, so its current cards must stay. The row guard
      // below already refuses to re-archive it; the cards follow the same rule.
      const owner = state.threads.find((t) => t.id === event.thread_id);
      if (owner && owner.last_seq > event.seq) return state;
      // Archiving is terminal for its requests too: its cards leave the
      // index at once instead of counting as needing attention.
      return {
        ...state,
        threads: state.threads.map((t) =>
          t.id === event.thread_id && t.last_seq <= event.seq
            ? { ...t, status: "archived", last_seq: event.seq }
            : t,
        ),
        approvals: state.approvals.filter((a) => a.thread_id !== event.thread_id),
      };
    }
    case "turn_started":
    case "turn_resumed":
    case "turn_completed":
    case "turn_failed":
      return {
        ...state,
        threads: state.threads.map((t) =>
          // A late turn event for an archived thread changes nothing: it
          // must not flip the row back to running, idle or failed and
          // resurrect it in the live lists.
          t.id === event.thread_id && t.status !== "archived" && t.last_seq <= event.seq
            ? {
                ...t,
                status:
                  event.kind === "turn_started" || event.kind === "turn_resumed"
                    ? "running"
                    : event.kind === "turn_failed"
                      ? "failed"
                      : "idle",
                last_seq: event.seq,
                updated_at: event.at,
              }
            : t,
        ),
        queue:
          event.kind === "turn_started"
            ? state.queue.filter((q) => q.id !== event.message_id)
            : state.queue,
      };
    case "approval_requested":
    case "user_input_requested": {
      // A late request from an archived thread raises no card. A thread
      // the index does not list (a delegated child, a record thread)
      // still surfaces its cards for answering.
      const owner = state.threads.find((t) => t.id === event.thread_id);
      if (owner?.status === "archived") return state;
      return {
        ...state,
        approvals: [
          ...state.approvals.filter((a) => a.id !== event.approval.id),
          event.approval,
        ],
      };
    }
    case "approval_resolved":
      return {
        ...state,
        approvals: state.approvals.filter((a) => a.id !== event.approval_id),
      };
    case "message_queue_updated":
      return { ...state, queue: state.queue.map((q) => q.id === event.message.id ? event.message : q) };
    case "message_queued":
      return {
        ...state,
        queue: [
          ...state.queue.filter((q) => q.id !== event.message.id),
          event.message,
        ],
      };
    case "message_removed":
      return {
        ...state,
        queue: state.queue.filter((q) => q.id !== event.message_id),
      };
    case "message_queue_merged":
      return {
        ...state,
        queue: state.queue
          .filter((q) => q.id !== event.merged_id)
          .map((q) => (q.id === event.message.id ? event.message : q)),
      };
    case "message_queue_moved": {
      // The two rows trade places; other threads' rows between them keep theirs.
      const at = state.queue.findIndex((q) => q.id === event.message_id);
      const anchorAt = state.queue.findIndex((q) => q.id === event.anchor_id);
      if (at < 0 || anchorAt < 0) return state;
      const queue = [...state.queue];
      [queue[at], queue[anchorAt]] = [queue[anchorAt], queue[at]];
      return { ...state, queue };
    }
    default:
      return state;
  }
}
