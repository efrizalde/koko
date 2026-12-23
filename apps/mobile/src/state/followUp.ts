// A message the transcript sends on the reader's behalf (a sign-in chip, "Reply in chat",
// "Change answer"): queued behind a running turn, otherwise sent as the next turn.
import { randomUUID } from "expo-crypto";
import { sendFollowUpWith } from "./followUpModel";
import { listedThread, loadThread, refresh, refreshQueue, rpc } from "./runtime";

export async function sendFollowUp(threadId: string, text: string) {
  // The owning machine's row decides queue versus send: a thread on another
  // computer is not in this computer's list.
  const thread = listedThread(threadId);
  const message = { parts: [{ type: "text" as const, text }] };
  const queueing = thread?.status === "running" || thread?.status === "awaiting-approval";
  await sendFollowUpWith({
    status: thread?.status,
    queue: () => rpc("queue.add", { thread_id: threadId, id: randomUUID(), message }),
    send: () => rpc("threads.send", { thread_id: threadId, message }),
    reread: async () => {
      if (queueing) {
        refreshQueue(threadId);
        await refresh();
      } else {
        await loadThread(threadId);
      }
    },
  });
}
