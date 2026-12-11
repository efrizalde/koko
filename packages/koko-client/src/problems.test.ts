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
