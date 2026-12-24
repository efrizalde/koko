import assert from "node:assert/strict";
import test from "node:test";
import {
  findCountLabel,
  findExpandTurnIds,
  findInGap,
  findPreservedIndex,
  findRoleLabel,
  findRowIndex,
  findStepIndex,
} from "../src/state/findModel.ts";

const hit = (over = {}) => ({
  seq: 5,
  turn_id: "t1",
  part: "message",
  item_id: "u1",
  offset: 0,
  length: 3,
  snippet: "the phrase",
  role: "user",
  ...over,
});
const rows = [
  { kind: "block", key: "u1", block: { kind: "user", id: "u1", seq: 5 }, nested: false, thinking: false },
  { kind: "work", key: "w1", turnId: "t2", label: "3 steps", failed: null, expanded: false },
  { kind: "agents", key: "g1", turnId: "t3", threadId: "th", launches: [], expanded: false },
  { kind: "block", key: "a1", block: { kind: "assistant", id: "answer:a1", messageId: "a1", seq: 9 }, nested: false, thinking: false },
];

test("role labels name who wrote the match", () => {
  assert.equal(findRoleLabel(hit()), "You");
  assert.equal(findRoleLabel(hit({ role: "assistant" })), "Reply");
  assert.equal(findRoleLabel(hit({ role: "assistant", part: "reasoning" })), "Reply · reasoning");
  assert.equal(findRoleLabel(hit({ role: "tool", part: "tool_output" })), "Tool result");
  assert.equal(findRoleLabel(hit({ role: undefined, part: "tool_input" })), "Tool input");
});

test("the count is honest about the whole history", () => {
  const base = { status: "done", index: -1, loaded: 50, total: 41, truncated: false };
  assert.equal(findCountLabel({ ...base, loaded: 41 }), "41 matches");
  assert.equal(findCountLabel({ ...base, index: 2 }), "3 of 41");
  assert.equal(findCountLabel({ ...base, loaded: 0, total: 0 }), "No matches");
  assert.equal(findCountLabel({ ...base, total: null, truncated: true }), "50+ matches");
  assert.equal(findCountLabel({ ...base, status: "searching" }), "Searching…");
  assert.equal(findCountLabel({ ...base, status: "failed" }), "");
});

test("stepping wraps through the loaded hits", () => {
  assert.equal(findStepIndex(-1, 3, false), 0);
  assert.equal(findStepIndex(-1, 3, true), 2);
  assert.equal(findStepIndex(2, 3, false), 0);
  assert.equal(findStepIndex(0, 3, true), 2);
  assert.equal(findStepIndex(0, 0, false), -1);
});

test("a refresh keeps the same message selected, only its position moves", () => {
  const first = hit({ seq: 5, item_id: "u1", offset: 0 });
  const second = hit({ seq: 9, item_id: "a1", offset: 4, role: "assistant" });
  // Identical snippet text in another message is a different hit.
  const twin = hit({ seq: 12, item_id: "a2", offset: 4, role: "assistant" });
  const earlier = hit({ seq: 2, item_id: "u0", offset: 0 });
  assert.equal(findPreservedIndex([first, second], 1, [earlier, first, second, twin]), 2);
  assert.equal(findPreservedIndex([first, second, twin], 2, [first, second, twin]), 2);
  // The selected hit vanished: clear the selection, so the count reads
  // matches again and the next step lands on the first result.
  assert.equal(findPreservedIndex([first, second], 1, [twin]), -1);
  assert.equal(findPreservedIndex([first, second], 1, []), -1);
  // No selection yet stays no selection, however the results move.
  assert.equal(findPreservedIndex([first], -1, [earlier, first]), -1);
});

test("a hit finds its visible row by seq or item id", () => {
  assert.equal(findRowIndex(rows, hit()), 0);
  assert.equal(findRowIndex(rows, hit({ seq: 99, item_id: "a1", role: "assistant" })), 3);
  assert.equal(findRowIndex(rows, hit({ seq: 99, item_id: "gone" })), -1);
});

test("folded work and agent groups expand before the jump lands", () => {
  const inWork = hit({ seq: 7, turn_id: "t2", part: "tool_output", item_id: "call1", role: "tool" });
  assert.deepEqual(findExpandTurnIds(rows, inWork), ["t2"]);
  const inAgents = hit({ seq: 8, turn_id: "t3", part: "tool_output", item_id: "call2", role: "tool" });
  assert.deepEqual(findExpandTurnIds(rows, inAgents), ["t3"]);
  const expanded = rows.map((row) => (row.kind === "agents" ? { ...row, expanded: true } : row));
  assert.equal(findRowIndex(expanded, inAgents), 2);
  assert.deepEqual(findExpandTurnIds(rows, hit()), []);
});

test("a hit in the skipped middle of a turn asks for paging", () => {
  const gapRows = [{ kind: "gap", key: "gap", turnId: "t9", skippedRows: 12 }];
  assert.equal(findInGap(gapRows, hit({ turn_id: "t9" })), true);
  assert.equal(findInGap(gapRows, hit({ turn_id: "t1" })), false);
});
