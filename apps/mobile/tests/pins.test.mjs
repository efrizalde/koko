import assert from "node:assert/strict";
import test from "node:test";
import {
  clearPinJump,
  pendingPinJump,
  pinNeedsExpand,
  pinRowIndex,
  requestPinJump,
} from "../src/state/pinsModel.ts";

const pin = (message_id, role = "user") => ({
  message_id,
  turn_id: "t1",
  seq: 5,
  role,
  preview: "x",
  pinned_at: "2026-12-12T00:00:00Z",
});
const rows = [
  { kind: "block", key: "u1", block: { kind: "user", id: "u1" }, nested: false, thinking: false },
  { kind: "work", key: "w1", turnId: "t1", label: "3 steps", failed: null, expanded: false },
  { kind: "block", key: "a1", block: { kind: "assistant", id: "answer:a1", messageId: "a1" }, nested: false, thinking: false },
];

test("a pinned prompt and answer find their rows", () => {
  assert.equal(pinRowIndex(rows, pin("u1")), 0);
  assert.equal(pinRowIndex(rows, pin("a1", "assistant")), 2);
  assert.equal(pinRowIndex(rows, pin("gone")), -1);
});

test("a pin inside folded work asks to expand first", () => {
  assert.equal(pinNeedsExpand(rows, pin("gone")), true);
  assert.equal(pinNeedsExpand(rows, pin("u1")), false);
  const expanded = rows.map((row) => (row.kind === "work" ? { ...row, expanded: true } : row));
  assert.equal(pinNeedsExpand(expanded, pin("gone")), false);
});

test("a jump request is pending until its generation clears", () => {
  requestPinJump("thread-1", pin("u1"));
  const request = pendingPinJump();
  assert.equal(request.threadId, "thread-1");
  clearPinJump(request.generation + 1);
  assert.equal(pendingPinJump(), request);
  clearPinJump(request.generation);
  assert.equal(pendingPinJump(), null);
});
