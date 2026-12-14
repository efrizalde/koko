import { describe, expect, test } from "bun:test";
import { describeProblem } from "./problems.ts";

const fail = (problem: object) => ({ message: "x", data: { problem } });

describe("file_not_responding", () => {
  test("names the file, the likely cause, and offers retry", () => {
    const view = describeProblem(
      fail({
        kind: "internal",
        subject: "file_not_responding",
        title: "notes.md isn't responding",
        hint: "It may be on a stalled mount or still downloading. Try again in a moment.",
        detail: "files.read: notes.md isn't responding",
        retryable: true,
      }),
      { action: "open this file" },
    );
    expect(view.title).toBe("notes.md isn't responding");
    expect(view.body).toContain("stalled mount");
    expect(view.action?.id).toBe("retry");
    expect(view.retryable).toBe(true);
  });

  test("falls back to plain words without daemon copy", () => {
    const view = describeProblem(fail({ kind: "internal", subject: "file_not_responding", retryable: true }), { action: "open this file" });
    expect(view.title).toBe("That file isn't responding");
    expect(view.body).toContain("still downloading");
    expect(view.action?.id).toBe("retry");
  });
});

describe("queue move refusals", () => {
  const refused = (subject: string, title?: string, hint?: string) =>
    fail({ kind: "conflict", subject, title, hint, retryable: true });

  test("a vanished anchor says the queue is current and stays retryable", () => {
    const view = describeProblem(refused("queue_anchor_gone", "That follow-up is no longer queued", "It already started or was removed. The queue below is current; move from there."), { action: "move the queued message" });
    expect(view.title).toBe("That follow-up is no longer queued");
    expect(view.body).toContain("current");
    expect(view.retryable).toBe(true);
  });

  test("a stale anchor falls back to plain words without daemon copy", () => {
    const view = describeProblem(refused("queue_anchor_stale"), { action: "move the queued message" });
    expect(view.title).toBe("Couldn't move that follow-up");
    expect(view.body).toContain("current");
    expect(view.retryable).toBe(true);
  });

  test("the dispatch boundary names the sending follow-up", () => {
    const view = describeProblem(refused("queue_boundary", "The next follow-up is already sending", "It crossed into its turn before the move landed. The queue below is current; move from there."), { action: "move the queued message" });
    expect(view.title).toBe("The next follow-up is already sending");
    expect(view.retryable).toBe(true);
  });
});

describe("agent update refusals", () => {
  test("a failed update names the agent, keeps the send retryable, and offers retry", () => {
    const view = describeProblem(
      fail({
        kind: "conflict",
        subject: "agent_update_failed",
        title: "Codex update failed",
        hint: "Your message was not sent. Check the Codex installation, then try sending again.",
        detail: "Codex update failed. Your message was not sent.",
        retryable: true,
      }),
      { action: "send your message" },
    );
    expect(view.title).toBe("Codex update failed");
    expect(view.body).toContain("not sent");
    expect(view.action?.id).toBe("retry");
    expect(view.retryable).toBe(true);
  });
});
