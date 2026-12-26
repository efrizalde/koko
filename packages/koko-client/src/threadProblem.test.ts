import { describe, expect, test } from "bun:test";
import { THREAD_PROBLEM_BODY, THREAD_PROBLEM_LABEL, THREAD_PROBLEM_TITLE, threadHasProblem } from "./threadProblem.ts";

describe("thread problem state", () => {
  test("only the stored-event marker counts", () => {
    expect(threadHasProblem({ problem: "stored_event_unreadable" })).toBe(true);
    expect(threadHasProblem({ problem: null })).toBe(false);
    expect(threadHasProblem({})).toBe(false);
    expect(threadHasProblem(null)).toBe(false);
    expect(threadHasProblem(undefined)).toBe(false);
  });

  test("copy names the damage and the way out, plainly", () => {
    expect(THREAD_PROBLEM_LABEL).toBe("Damaged");
    expect(THREAD_PROBLEM_TITLE).toContain("cannot be read");
    expect(THREAD_PROBLEM_BODY).toContain("stored event is damaged");
    expect(THREAD_PROBLEM_BODY).toContain("data is untouched");
    expect(THREAD_PROBLEM_BODY).not.toContain("\u2014");
  });
});
