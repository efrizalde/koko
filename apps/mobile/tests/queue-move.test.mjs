import assert from "node:assert/strict";
import test from "node:test";
import { applyIndexEvent } from "../src/state/indexProjection.ts";

const item = (id, thread_id = "t1") => ({ id, thread_id, message: { parts: [{ type: "text", text: id }] } });
const state = (queue) => ({ threads: [], approvals: [], queue });
const ids = (s) => s.queue.map((q) => q.id);
const moved = (message_id, anchor_id, thread_id = "t1") => ({ kind: "message_queue_moved", thread_id, seq: 9, at: "2026-10-24T10:00:00Z", message_id, anchor_id });

test("a moved event swaps the two rows in send order", () => {
  const s = state([item("a"), item("b"), item("c")]);
  assert.deepEqual(ids(applyIndexEvent(s, moved("c", "b"))), ["a", "c", "b"]);
  assert.deepEqual(ids(applyIndexEvent(s, moved("a", "b"))), ["b", "a", "c"]);
});

test("rows of other threads between the pair keep their places", () => {
  const s = state([item("a"), item("x", "t2"), item("b")]);
  assert.deepEqual(ids(applyIndexEvent(s, moved("b", "a"))), ["b", "x", "a"]);
});

test("a move naming a row that already left changes nothing", () => {
  const s = state([item("a"), item("b")]);
  assert.deepEqual(ids(applyIndexEvent(s, moved("b", "gone"))), ["a", "b"]);
  assert.deepEqual(ids(applyIndexEvent(s, moved("gone", "b"))), ["a", "b"]);
});
