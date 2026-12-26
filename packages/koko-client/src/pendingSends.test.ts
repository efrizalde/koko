import { expect, test } from "bun:test";
import { createPendingStore, settleReceipt, withPending, type PendingSend } from "./pendingSends.ts";
import { createNewChats, optimisticThread } from "./newChat.ts";

const failed = (id: string, text: string): PendingSend => ({
  id,
  threadId: "t1",
  message: { parts: [{ type: "text", text }] },
  at: "2026-12-15T00:00:00.000Z",
  delivery: "send",
  state: "failed",
  error: "Could not start. Your message is saved.",
});

test("dismissing a failure keeps the prompt bubble, readable and copyable", () => {
  const store = createPendingStore();
  store.add(failed("m1", "keep this prompt"));
  store.update("t1", "m1", { dismissed: true });
  const pending = store.pendingFor("t1");
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ state: "failed", dismissed: true });
  const blocks = withPending([], pending);
  expect(blocks).toHaveLength(1);
  expect(blocks[0]).toMatchObject({ kind: "user", id: "m1", message: { parts: [{ type: "text", text: "keep this prompt" }] } });
});

test("a retried new chat reuses its thread and message ids, and a follow-up is a separate send", async () => {
  const calls: [string, string][] = [];
  let attempts = 0;
  const chats = createNewChats();
  const message = { parts: [{ type: "text" as const, text: "first prompt" }] };
  const thread = optimisticThread({ id: "t1", projectId: "p1", provider: { kind: "codex", instance: "default" }, permissionMode: "supervised", message });
  const start = chats.start({ threadId: "t1", messageId: "m1", message, worktree: false, thread }, async (first, messageId) => {
    attempts++;
    calls.push([first.parts[0]!.type === "text" ? first.parts[0].text : "", messageId]);
    if (attempts === 1) throw new Error("agent binary missing");
    return thread;
  });
  expect((await start).state).toBe("failed");
  // The follow-up typed while the failure showed must not replace the first prompt:
  // retrying with no edit re-sends the original message under the same ids.
  const retried = await chats.retry("t1");
  expect(retried?.state).toBe("created");
  expect(calls).toEqual([["first prompt", "m1"], ["first prompt", "m1"]]);
  expect(chats.get("t1")?.message).toEqual(message);
});

import { heldWaitingLabel, waitingLabel } from "./pendingSends.ts";

test("a held chat waits in the app, says so, and settles through heldOutcome once", async () => {
  const chats = createNewChats();
  const message = { parts: [{ type: "text" as const, text: "with big files" }] };
  const thread = optimisticThread({ id: "t-held", projectId: "p1", provider: { kind: "codex", instance: "default" }, permissionMode: "supervised", message });
  const started = await chats.start(
    { threadId: "t-held", messageId: "m-held", message, worktree: false, thread, machineId: "away", machineName: "satyamas" },
    async () => ({ queued: { held: true } }),
  );
  expect(started.state).toBe("waiting");
  expect(started.held).toBe(true);
  expect(started.outboxId).toBeUndefined();
  // The held line names the machine and the stay-open requirement; the queued line does not.
  expect(heldWaitingLabel("satyamas")).toContain("Waiting for satyamas");
  expect(heldWaitingLabel("satyamas")).toContain("keep Koko open");
  expect(waitingLabel("satyamas")).toBe("Waiting for satyamas");
  expect(chats.heldOutcome("t-held", { state: "created" })?.state).toBe("created");
  expect(chats.get("t-held")?.held).toBe(false);
  // Settled is settled: a late second outcome changes nothing.
  expect(chats.heldOutcome("t-held", { state: "failed", error: "late" })).toBeUndefined();
  expect(chats.get("t-held")?.state).toBe("created");
});

test("a held chat that fails keeps its thread and the failure line for Retry", async () => {
  const chats = createNewChats();
  const message = { parts: [{ type: "text" as const, text: "with big files" }] };
  const thread = optimisticThread({ id: "t-held-fail", projectId: "p1", provider: { kind: "codex", instance: "default" }, permissionMode: "supervised", message });
  await chats.start({ threadId: "t-held-fail", messageId: "m1", message, worktree: false, thread }, async () => ({ queued: { held: true } }));
  const failedChat = chats.heldOutcome("t-held-fail", { state: "failed", error: "b.bin is no longer on this machine" });
  expect(failedChat?.state).toBe("failed");
  expect(failedChat?.error).toContain("b.bin");
  expect(failedChat?.thread.status).toBe("failed");
});

test("a retried send the daemon queued leaves only the queue row", () => {
  const store = createPendingStore();
  store.add(failed("m1", "while you work"));
  store.add(failed("m2", "now"));
  settleReceipt(store, "t1", "m1", { queued: true });
  settleReceipt(store, "t1", "m2", { queued: false });
  expect(store.pendingFor("t1").map((send) => [send.id, send.state])).toEqual([["m2", "accepted"]]);
});
