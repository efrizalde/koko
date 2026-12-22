import { expect, test } from "bun:test";
import { queueHoldFor, queueHoldLabel, queueHoldMayChange, queueHoldNotice, queuedPausedCount, queuedSummary } from "./queueHold.ts";
import type { QueueHold } from "./types.ts";

const hold = (thread_id: string, reason: QueueHold["reason"]): QueueHold => ({ thread_id, turn_id: "turn", reason });

test("the pause is read per thread, and only from the daemon's list", () => {
  const holds = [hold("a", "stopped"), hold("b", "usage_limit")];
  expect(queueHoldFor(holds, "a")?.reason).toBe("stopped");
  expect(queueHoldFor(holds, "b")?.reason).toBe("usage_limit");
  expect(queueHoldFor(holds, "c")).toBeNull();
  expect(queueHoldFor(undefined, "a")).toBeNull();
  expect(queueHoldFor([], "a")).toBeNull();
});

test("each reason names its pause once, short and full", () => {
  expect(queueHoldLabel("stopped")).toBe("Paused · turn stopped");
  expect(queueHoldLabel("failed")).toBe("Paused · turn failed");
  expect(queueHoldLabel("usage_limit")).toBe("Paused · usage limit");
  expect(queueHoldNotice("stopped")).toContain("turn was stopped");
  expect(queueHoldNotice("failed")).toContain("turn failed");
  expect(queueHoldNotice("usage_limit")).toContain("usage limit");
});

test("individually paused follow-ups are counted and named in the summary", () => {
  const items = [{ paused: true }, {}, { paused: true }] as never[];
  expect(queuedPausedCount(items)).toBe(2);
  expect(queuedSummary(3)).toBe("3 queued");
  expect(queuedSummary(3, 1)).toBe("3 queued · 1 paused");
  expect(queuedSummary(3, 3)).toBe("3 queued · paused");
  expect(queuedSummary(3, 1, true)).toBe("3 queued · paused");
  expect(queuedSummary(1, 1)).toBe("1 queued · paused");
});

test("events that can pause or clear the hold ask for a queue re-read", () => {
  // A settled turn may pause the queue.
  expect(queueHoldMayChange("turn_completed")).toBe(true);
  expect(queueHoldMayChange("turn_failed")).toBe(true);
  // A manual send or a resume starts a newer turn, which clears it.
  expect(queueHoldMayChange("turn_started")).toBe(true);
  expect(queueHoldMayChange("turn_resumed")).toBe(true);
  // A follow-up queued behind a held queue, and emptying the queue.
  expect(queueHoldMayChange("message_queued")).toBe(true);
  expect(queueHoldMayChange("message_removed")).toBe(true);
  // Row edits and streaming output never change the hold.
  expect(queueHoldMayChange("message_queue_updated")).toBe(false);
  expect(queueHoldMayChange("message_queue_moved")).toBe(false);
  expect(queueHoldMayChange("assistant_text")).toBe(false);
});
