import { expect, test } from "bun:test";
import { queueHoldFor, queueHoldLabel, queueHoldNotice } from "./queueHold.ts";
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
