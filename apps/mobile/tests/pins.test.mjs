import assert from "node:assert/strict";
import test from "node:test";
import {
  clearPinJump,
  jumpFallbackRowIndex,
  jumpTurnId,
  pendingPinJump,
  pinNeedsExpand,
  pinRowIndex,
  requestPinJump,
  threadLinkSeq,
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
  { kind: "block", key: "u1", block: { kind: "user", id: "u1", seq: 3, turnId: "t1" }, nested: false, thinking: false },
  { kind: "work", key: "w1", turnId: "t1", label: "3 steps", failed: null, expanded: false },
  { kind: "block", key: "a1", block: { kind: "assistant", id: "answer:a1", messageId: "a1", seq: 5, turnId: "t1" }, nested: false, thinking: false },
];
const blocks = [
  { kind: "user", seq: 3, turnId: "t1" },
  { kind: "tool", seq: 4, turnId: "t1" },
  { kind: "assistant", seq: 5, turnId: "t1" },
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

test("a saved excerpt seq lands on its prompt or answer row", () => {
  assert.equal(pinRowIndex(rows, { seq: 3 }), 0);
  assert.equal(pinRowIndex(rows, { seq: 5 }), 2);
  assert.equal(pinRowIndex(rows, { seq: 99 }), -1);
  assert.equal(pinNeedsExpand(rows, { seq: 99 }), false, "a seq alone names no turn to expand");
});

test("a loaded excerpt block names its turn, a tool seq names nothing", () => {
  assert.equal(jumpTurnId(blocks, { seq: 5 }), "t1");
  assert.equal(jumpTurnId(blocks, { seq: 4 }), undefined);
  assert.equal(jumpTurnId(blocks, { seq: 99 }), undefined);
});

test("a hidden excerpt row lands on its turn, an absent one nowhere", () => {
  const folded = rows.slice(0, 2);
  assert.equal(jumpFallbackRowIndex(folded, blocks, { seq: 5 }), 1, "the work row");
  assert.equal(jumpFallbackRowIndex(rows.slice(0, 1), blocks, { seq: 5 }), 0, "else the prompt");
  assert.equal(jumpFallbackRowIndex(folded, blocks, { seq: 99 }), -1);
});

test("only a positive integer seq in the query is read from a thread link", () => {
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=7"), 7);
  assert.equal(threadLinkSeq("koko://thread/thread-1?text=hi&seq=7#top"), 7);
  assert.equal(threadLinkSeq("koko://thread/thread-1"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=0"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=-3"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=1.5"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=abc&send=1"), undefined);
  // A seq spelled in the fragment is not in the query.
  assert.equal(threadLinkSeq("koko://thread/thread-1#top?seq=7"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?text=hi#top?seq=7"), undefined);
  // Only the plain decimal spelling a saved excerpt writes counts.
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=1e3"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=0x10"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=%2B7"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=7.0"), undefined);
  assert.equal(threadLinkSeq("koko://thread/thread-1?seq=%207"), undefined);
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

test("message search opens a streamed answer even when the completion seq differs", () => {
  const target = { seq: 12, matchedItemId: "a1" };
  assert.equal(pinRowIndex(rows, target), 2);
  assert.equal(jumpTurnId([rows[2].block], target), "t1");
  assert.equal(jumpFallbackRowIndex(rows.slice(0, 2), [rows[2].block], target), 1);
  assert.equal(pinRowIndex(rows, { seq: 5, matchedItemId: "gone" }), -1);
});
