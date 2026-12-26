import { describe, expect, test } from "bun:test";
import { isSteerTurnEnded, palQueueNote, runningTurnId } from "./steering.ts";
import { applyEvent, emptyThreadState } from "./transcript.ts";

test("a confirmed steer carries its label through transcript replay", () => {
  const event = {
    kind: "message_steered" as const, seq: 1, thread_id: "t", turn_id: "turn",
    at: "2026-12-15T00:00:00.000Z", message_id: "m", message: { parts: [] },
  };
  const state = applyEvent(emptyThreadState(), event);
  expect(state.blocks).toMatchObject([{ kind: "user", id: "m", steered: true }]);
  const answer = applyEvent(state, {
    ...event, kind: "async_questions_answered", seq: 2, message_id: "answer", request_id: "q", answers: [],
  });
  expect(answer.blocks[1]).toMatchObject({ kind: "user", id: "answer" });
  expect(answer.blocks[1]).not.toHaveProperty("steered");
});

const block = (kind: string, turnId: string) => ({ kind, turnId });

describe("runningTurnId", () => {
  test("names the latest turn with no end block while running", () => {
    const blocks = [block("user", "t1"), block("turn_end", "t1"), block("user", "t2"), block("assistant", "t2")];
    expect(runningTurnId(blocks, "running")).toBe("t2");
    expect(runningTurnId(blocks, "awaiting-approval")).toBe("t2");
  });

  test("names nothing when the thread is not running", () => {
    const blocks = [block("user", "t1"), block("assistant", "t1")];
    expect(runningTurnId(blocks, "idle")).toBeUndefined();
    expect(runningTurnId(blocks, null)).toBeUndefined();
    expect(runningTurnId([], "running")).toBeUndefined();
  });

  test("a tail of only ended turns names nothing, even while running", () => {
    const blocks = [block("user", "t1"), block("turn_end", "t1")];
    expect(runningTurnId(blocks, "running")).toBeUndefined();
  });

  test("skips unattributed blocks", () => {
    const blocks = [block("user", "t1"), block("notice", "")];
    expect(runningTurnId(blocks, "running")).toBe("t1");
  });
});

describe("isSteerTurnEnded", () => {
  const fail = (problem: object) => ({ message: "x", data: { problem } });

  test("recognizes the named-steer refusal", () => {
    expect(isSteerTurnEnded(fail({ kind: "conflict", subject: "steer_turn_ended", retryable: false }))).toBe(true);
  });

  test("transport failures and other conflicts are not it", () => {
    expect(isSteerTurnEnded(new Error("socket closed"))).toBe(false);
    expect(isSteerTurnEnded(fail({ kind: "offline", subject: "network" }))).toBe(false);
    expect(isSteerTurnEnded(fail({ kind: "conflict", subject: "queue_boundary" }))).toBe(false);
    expect(isSteerTurnEnded(null)).toBe(false);
  });
});

test("a Pal's queued message says why it waits, and nothing when it is about to join", () => {
  const thread = (status: "running" | "awaiting-approval" | "idle", kind: string) => ({ status, provider: { kind } });
  expect(palQueueNote("Vega", thread("running", "claude-code"))).toBeNull();
  expect(palQueueNote("Vega", thread("running", "opencode"))).toBe("Vega reads this next");
  expect(palQueueNote("Vega", thread("running", "cursor"))).toBe("Vega reads this next");
  expect(palQueueNote("", thread("awaiting-approval", "codex"))).toBe("Answer above and your Pal reads this");
  expect(palQueueNote("Vega", thread("idle", "opencode"))).toBeNull();
  expect(palQueueNote("Vega", thread("running", "antigravity"), "1.4.9")).toBe("Vega reads this next");
  expect(palQueueNote("Vega", thread("running", "antigravity"), "1.5.14")).toBeNull();
});
