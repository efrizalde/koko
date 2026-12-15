import { expect, test } from "bun:test";
import { createPendingStore, withPending, type PendingSend } from "./pendingSends.ts";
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
