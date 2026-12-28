// A follow-up that failed to send stays in the conversation as a failed bubble with Retry and
// Edit (P1-17), the way a failed new chat does. One store per app over the shared model
// (`packages/koko-client/src/pendingSends.ts`); the real user block replaces the pending one by
// id, since the send passes the pending id as `message_id`.
import { randomUUID } from "expo-crypto";
import { useCallback, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { createPendingStore, noteAgentUpdateWait, settledPending, settleReceipt, withPending, type PendingSend } from "../../../../packages/koko-client/src/pendingSends";
import { extractPalMentions } from "../../../../packages/koko-client/src/composerTokens";
import type { Block } from "./transcript";
import type { ThreadPalMention, UserMessage } from "./protocol";
import { ConnectionClosedError } from "../../../../packages/koko-client/src/client";
import { OfflineError } from "../../../../packages/koko-client/src/machines";
import { queueSend } from "./outbox";
import { SendReconciler, type ReconcileOutcome, type ReconcilingSend } from "./sendReconcileModel";
import { errorText, loadThread, machineHub, machineNameFor, onRemoteThreadEvent, onSubscriptionReady, onThreadEvent, rpc } from "./runtime";

export const pendingSends = createPendingStore();
// A send held by its agent's update shows as waiting on its bubble, and clears when the wait ends.
onThreadEvent((event) => noteAgentUpdateWait(pendingSends, event));
onRemoteThreadEvent((event) => noteAgentUpdateWait(pendingSends, event));
export { withPending, settledPending };

export function usePendingSends(threadId: string) {
  const read = useCallback(() => pendingSends.pendingFor(threadId), [threadId]);
  return useSyncExternalStore(pendingSends.subscribe, read, read);
}

export function usePendingSend(threadId: string, id: string): PendingSend | undefined {
  return usePendingSends(threadId).find((send) => send.id === id);
}

/** Drop pending sends whose real block arrived. Call from an effect, never during render. */
export function settlePending(threadId: string, blocks: readonly Block[]) {
  for (const id of settledPending(blocks, pendingSends.pendingFor(threadId))) {
    reconciler.remove(id);
    pendingSends.remove(threadId, id);
  }
}

// A send whose connection dropped mid-flight (backgrounded, suspended, the
// socket died before the receipt) is not a failure: the message may already
// have landed. It stays visibly sending and is resent with the same
// `message_id` when the link returns, which the daemon dedupes, so
// send-and-switch never waits for a manual retry and never duplicates.
const reconciler = new SendReconciler<{ message: UserMessage; palMentions?: ThreadPalMention[]; replyToConsultationId?: string | null }>();
let reconcileRetry: ReturnType<typeof setTimeout> | null = null;

function scheduleReconcileRetry() {
  if (reconcileRetry || reconciler.size === 0) return;
  reconcileRetry = setTimeout(() => {
    reconcileRetry = null;
    void flushReconcilingSends();
  }, 15_000);
}

async function attemptReconcile(
  send: ReconcilingSend<{ message: UserMessage; palMentions?: ThreadPalMention[]; replyToConsultationId?: string | null }>,
): Promise<ReconcileOutcome> {
  // Settled another way while waiting (its real block arrived): never resend.
  const pending = pendingSends.pendingFor(send.threadId).find((p) => p.id === send.id);
  if (!pending || pending.state !== "sending") return "delivered";
  const palMentions = send.message.palMentions ?? extractPalMentions(send.message.message.parts);
  const replyTo = send.message.replyToConsultationId ?? undefined;
  try {
    const receipt = await rpc("threads.send", {
      thread_id: send.threadId,
      message: send.message.message,
      message_id: send.id,
      ...(palMentions.length ? { pal_mentions: palMentions } : {}),
      ...(replyTo ? { reply_to_consultation_id: replyTo } : {}),
    });
    settleReceipt(pendingSends, send.threadId, send.id, receipt);
    void loadThread(send.threadId).catch(() => {});
    return "delivered";
  } catch (e) {
    // The thread's machine went away meanwhile: hand the send to the outbox.
    const machine = e instanceof OfflineError ? machineHub().machineOfThread(send.threadId) : undefined;
    if (machine) {
      try {
        await queueSend(machine, { thread_id: send.threadId, message: send.message.message, message_id: send.id });
        return "delivered";
      } catch (queueError) {
        e = queueError;
      }
    }
    if (e instanceof ConnectionClosedError) return "waiting";
    const error = errorText(e, { action: "send your message", machine: machineNameFor({ thread_id: send.threadId }) });
    pendingSends.update(send.threadId, send.id, { state: "failed", error, dismissed: false });
    return "failed";
  }
}

/** Resend every send the connection dropped, once each; still-offline sends keep waiting. */
export async function flushReconcilingSends(): Promise<void> {
  await reconciler.flush(attemptReconcile);
  scheduleReconcileRetry();
}

onSubscriptionReady(() => void flushReconcilingSends());
AppState.addEventListener("change", (next) => {
  if (next === "active") void flushReconcilingSends();
});

/**
 * `threads.send` that leaves a failed bubble instead of throwing. Resolves with the receipt, or null when it failed.
 * The one throw: a new send to an away machine whose local queue write failed, so the composer keeps the draft.
 */
export async function sendWithPending(
  threadId: string,
  message: UserMessage,
  existing?: string,
  options?: { pal_mentions?: ThreadPalMention[]; reply_to_consultation_id?: string | null },
) {
  const id = existing ?? randomUUID();
  const palMentions = options?.pal_mentions ?? extractPalMentions(message.parts);
  const replyTo = options?.reply_to_consultation_id ?? undefined;
  if (existing) pendingSends.update(threadId, id, { state: "sending", error: undefined, dismissed: false });
  try {
    const receipt = await rpc("threads.send", {
      thread_id: threadId,
      message,
      message_id: id,
      ...(palMentions.length ? { pal_mentions: palMentions } : {}),
      ...(replyTo ? { reply_to_consultation_id: replyTo } : {}),
    });
    // A first send has no pending entry yet, so only a retry or a queued answer changes anything.
    settleReceipt(pendingSends, threadId, id, receipt);
    void loadThread(threadId).catch(() => {});
    return receipt;
  } catch (e) {
    // The thread's machine is away: the message waits in the outbox and goes when the machine returns.
    const machine = e instanceof OfflineError ? machineHub().machineOfThread(threadId) : undefined;
    if (machine) {
      if (!existing) pendingSends.add({ id, threadId, message, at: new Date().toISOString(), delivery: "send", state: "sending" });
      try {
        await queueSend(machine, { thread_id: threadId, message, message_id: id });
        return null;
      } catch (queueError) {
        // The local queue write failed, so the send was never accepted (#534). A send from the composer
        // throws: the composer puts the text and attachments back with the error, and no bubble stays.
        // A retry from a failed bubble keeps that bubble, with the new error.
        if (!existing) {
          pendingSends.remove(threadId, id);
          throw queueError;
        }
        e = queueError;
      }
    }
    // The connection dropped before an answer (backgrounding, suspension, a
    // dead socket): the message may have landed, so it is not failed. The
    // bubble stays sending and the send reconciles with the same id when
    // the link returns or the app comes back, never a duplicate.
    if (e instanceof ConnectionClosedError) {
      if (!existing) pendingSends.add({ id, threadId, message, at: new Date().toISOString(), delivery: "send", state: "sending" });
      else pendingSends.update(threadId, id, { state: "sending", error: undefined, dismissed: false });
      reconciler.add({ threadId, id, message: { message, palMentions: palMentions.length ? palMentions : undefined, replyToConsultationId: replyTo } });
      scheduleReconcileRetry();
      return null;
    }
    const error = errorText(e, { action: "send your message", machine: machineNameFor({ thread_id: threadId }) });
    if (existing) pendingSends.update(threadId, id, { state: "failed", error, dismissed: false });
    else pendingSends.add({ id, threadId, message, at: new Date().toISOString(), delivery: "send", state: "failed", error });
    return null;
  }
}

/** Dismiss a failure row: the bubble stays readable and copyable, without Try again/Edit. */
export function dismissPending(send: PendingSend) {
  pendingSends.update(send.threadId, send.id, { dismissed: true });
}

export function retryPending(send: PendingSend) {
  return sendWithPending(send.threadId, send.message, send.id);
}

type EditListener = (message: UserMessage) => void;
const editors = new Map<string, EditListener>();
/** The thread screen takes an edited failed message back into its composer. */
export function onEditPending(threadId: string, listener: EditListener) {
  editors.set(threadId, listener);
  return () => {
    if (editors.get(threadId) === listener) editors.delete(threadId);
  };
}
export function editPending(send: PendingSend) {
  reconciler.remove(send.id);
  pendingSends.remove(send.threadId, send.id);
  editors.get(send.threadId)?.(send.message);
}
/** An edit-from-here rewind hands its message back to the thread screen's composer. */
export function restoreEditedMessage(threadId: string, message: UserMessage) {
  editors.get(threadId)?.(message);
}
