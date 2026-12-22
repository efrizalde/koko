import { canSteer, isSteerTurnEnded } from "../../../../packages/koko-client/src/steering.ts";
import { isSubagentThread } from "../../../../packages/koko-client/src/subagents.ts";
import type { QueuedMessage, Thread } from "./protocol";
import type { rpc } from "./runtime";

export function canSteerQueued(thread: Thread | undefined, item: QueuedMessage) {
  return thread?.id === item.thread_id && thread.status === "running" && canSteer(thread.provider)
    && !isSubagentThread(thread) && !thread.moved && !thread.inbound && !item.paused && !item.blocked_reason;
}

// Like desktop, only steer after a confirmed removal. A stale row may already
// have been dispatched. Never auto-resend an ambiguous transport failure.
export async function steerQueued(call: typeof rpc, item: QueuedMessage, turn: string, id: string,
  onFailed: (error: unknown) => void) {
  const { thread_id, message } = item;
  await call("queue.remove", { thread_id, id: item.id });
  try {
    try {
      await call("threads.steer", { thread_id, id, message, expected_turn_id: turn });
      return "sent";
    } catch (error) {
      if (!isSteerTurnEnded(error)) throw error;
      await call("queue.add", { thread_id, id, message });
      return "queued";
    }
  } catch (error) {
    onFailed(error);
    return "failed";
  }
}
