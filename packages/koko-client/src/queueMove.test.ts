import { expect, test } from "bun:test";
import { applyQueueMove, canMoveQueued, isQueueMoveRefusal, queueMoveAnchor } from "./queueMove.ts";
import type { QueuedMessage } from "./types.ts";

const item = (id: string): QueuedMessage => ({ id, thread_id: "t", message: { parts: [{ type: "text", text: id }] } });
const queue = [item("a"), item("b"), item("c")];
const ids = (items: readonly QueuedMessage[]) => items.map((i) => i.id);

test("a move names the neighbor it crosses", () => {
  expect(queueMoveAnchor(queue, "b", "up")).toBe("a");
  expect(queueMoveAnchor(queue, "b", "down")).toBe("c");
  expect(queueMoveAnchor(queue, "a", "down")).toBe("b");
  expect(queueMoveAnchor(queue, "c", "up")).toBe("b");
});

test("the ends have no move, and neither does a row that left the queue", () => {
  expect(queueMoveAnchor(queue, "a", "up")).toBeNull();
  expect(queueMoveAnchor(queue, "c", "down")).toBeNull();
  expect(queueMoveAnchor(queue, "gone", "up")).toBeNull();
  expect(canMoveQueued(queue, "a", "up")).toBe(false);
  expect(canMoveQueued(queue, "a", "down")).toBe(true);
});

test("applying a move swaps exactly the two neighbors", () => {
  expect(ids(applyQueueMove(queue, "c", "b"))).toEqual(["a", "c", "b"]);
  expect(ids(applyQueueMove(queue, "a", "b"))).toEqual(["b", "a", "c"]);
  // The moved rows keep their messages untouched.
  const moved = applyQueueMove(queue, "c", "b");
  expect(moved[1].message).toBe(queue[2].message);
  expect(moved[2].message).toBe(queue[1].message);
});

test("a move that no longer fits the list leaves it alone for a re-read", () => {
  // Not neighbors anymore (another client reordered first).
  expect(ids(applyQueueMove(queue, "a", "c"))).toEqual(["a", "b", "c"]);
  // A row vanished (sent or removed).
  expect(ids(applyQueueMove(queue, "b", "gone"))).toEqual(["a", "b", "c"]);
  expect(ids(applyQueueMove(queue, "gone", "b"))).toEqual(["a", "b", "c"]);
});

test("the three typed refusals are recognized for a re-read", () => {
  const refusal = (subject: string) => ({ message: "x", data: { problem: { kind: "conflict", subject, detail: "x" } } });
  expect(isQueueMoveRefusal(refusal("queue_anchor_gone"))).toBe(true);
  expect(isQueueMoveRefusal(refusal("queue_anchor_stale"))).toBe(true);
  expect(isQueueMoveRefusal(refusal("queue_boundary"))).toBe(true);
  expect(isQueueMoveRefusal(refusal("record_thread"))).toBe(false);
  expect(isQueueMoveRefusal(new Error("boom"))).toBe(false);
});
