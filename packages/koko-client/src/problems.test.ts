import { describe, expect, test } from "bun:test";
import { describeProblem, describeTurnFailure, isArchiveNewActivity } from "./problems.ts";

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

describe("stale archive refusal", () => {
  const refused = fail({
    kind: "conflict",
    subject: "archive_new_activity",
    title: "This thread has new activity",
    hint: "It was not archived. The list is current now; open the thread to see what arrived.",
    retryable: false,
  });

  test("is recognised apart from a transport failure", () => {
    expect(isArchiveNewActivity(refused)).toBe(true);
    expect(isArchiveNewActivity(fail({ kind: "conflict", subject: "queue_anchor_stale", retryable: true }))).toBe(false);
    expect(isArchiveNewActivity(new Error("offline"))).toBe(false);
  });

  test("says the thread was not archived and never offers the same retry", () => {
    const view = describeProblem(refused, { action: "archive the thread" });
    expect(view.title).toBe("This thread has new activity");
    expect(view.body).toContain("not archived");
    expect(view.retryable).toBe(false);
    expect(view.action).toBeUndefined();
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

describe("turn failure update copy", () => {
  test("a named missing command keeps its update and restart words", () => {
    const view = describeTurnFailure(
      {
        error: "Unknown command: /compact",
        problem: {
          kind: "update_needed",
          subject: "grok",
          title: "Update Grok Build",
          hint: "This Grok Build does not support the compact command. Update Grok Build, then restart this session and compact again.",
          detail: "Unknown command: /compact",
        },
      },
      { provider: "grok-build" },
    );
    expect(view?.title).toBe("Update Grok Build");
    expect(view?.body).toContain("does not support the compact command");
    expect(view?.body).toContain("restart this session");
    expect(view?.action?.id).toBe("update_agent");
  });

  test("without daemon copy the generic update line stays", () => {
    const view = describeTurnFailure(
      { error: "too old", problem: { kind: "update_needed", subject: "grok", detail: "too old" } },
      { provider: "grok-build" },
    );
    expect(view?.body).toContain("older than Koko needs");
  });
});
