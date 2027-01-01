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

test("sent entries label their source and nearest follows the reading place", async () => {
  const { sentEntries, nearestSentId } = await import("../src/state/findModel.ts");
  const user = (id, parts, over = {}) => ({
    kind: "block", key: id, nested: false, thinking: false,
    block: { kind: "user", id, turnId: id, at: "2026-12-24T00:00:00Z", seq: 1, message: { parts }, ...over },
  });
  const entries = sentEntries([
    user("a", [{ type: "text", text: "  first   ask " }]),
    { kind: "work", key: "w", turnId: "a", label: "1 step", failed: null, expanded: false },
    user("b", [
      { type: "system_row", kind: "schedule", text: "Nightly check" },
      { type: "text", text: "run it" },
    ]),
    user("c", [{ type: "thread_message", message_id: "m", from_title: "Planner", purpose: "note", body: "from elsewhere" }]),
    user("d", [{ type: "image", media_type: "image/png", data: "" }], { steered: true }),
    user("e", [{ type: "agent_results", results: [] }]),
    user("f", [{ type: "system_row", kind: "schedule", text: "Weekly digest" }]),
    user("g", [{ type: "text", text: "You" }]),
  ]);
  assert.deepEqual(entries.map((e) => [e.id, e.source, e.mine, e.preview]), [
    ["a", "You", true, "first ask"],
    ["b", "Nightly check", false, "run it"],
    ["c", "From Planner", false, "from elsewhere"],
    ["d", "You · steered", true, "Image"],
    // No previewable parts, or a preview that only repeats the source:
    // no preview line, so the row never says the same words twice.
    ["e", "Agent results", false, ""],
    ["f", "Weekly digest", false, ""],
    ["g", "You", true, ""],
  ]);
  assert.equal(nearestSentId(entries, 0), "a");
  assert.equal(nearestSentId(entries, 3), "c");
  assert.equal(nearestSentId(entries, 99), "g");
  assert.equal(nearestSentId([], 0), null);
});

test("the empty sent list names the filter and dates stay short", async () => {
  const { sentEmptyLabel, findDateLabel } = await import("../src/state/findModel.ts");
  assert.equal(sentEmptyLabel("all"), "No sent messages yet.");
  assert.equal(sentEmptyLabel("mine"), "No messages from you yet.");
  const now = new Date(2026, 11, 24, 12);
  assert.equal(findDateLabel(new Date(2026, 11, 24, 9).toISOString(), now), "");
  const sameYear = findDateLabel(new Date(2026, 11, 20, 9).toISOString(), now);
  assert.ok(sameYear.includes("20") && !sameYear.includes("2026"), sameYear);
  assert.ok(findDateLabel(new Date(2025, 11, 20, 9).toISOString(), now).includes("2025"));
  assert.equal(findDateLabel("not a date", now), "");
  assert.equal(findDateLabel(undefined, now), "");
});

test("queued and held sends join the list after loaded messages", async () => {
  const { pendingSentEntries } = await import("../src/state/findModel.ts");
  const entries = pendingSentEntries(
    [
      { id: "q1", thread_id: "t", message: { parts: [{ type: "text", text: "later ask" }] } },
      { id: "q2", thread_id: "t", paused: true, message: { parts: [{ type: "text", text: "held back" }] } },
      { id: "q3", thread_id: "t", message: { parts: [{ type: "thread_message", message_id: "m", from_title: "Planner", purpose: "note", body: "queued note" }] } },
    ],
    [{ id: "h1", body: "  review   this ", created_at: "2026-12-24T00:00:00Z" }],
    () => "Planner",
  );
  assert.deepEqual(entries.map((e) => [e.id, e.source, e.mine, e.preview, e.pending]), [
    ["queued:q1", "You · queued", true, "later ask", "queued"],
    ["queued:q2", "You · queued · paused", true, "held back", "queued"],
    ["queued:q3", "From Planner · queued", false, "queued note", "queued"],
    ["held:h1", "Planner · waiting for you", false, "review this", "held"],
  ]);
});

test("sent previews never split a character at the clip", async () => {
  const { pendingSentEntries } = await import("../src/state/findModel.ts");
  const family = "👨‍👩‍👧‍👦";
  const entries = pendingSentEntries(
    [{ id: "q1", thread_id: "t", message: { parts: [{ type: "text", text: family.repeat(100) }] } }],
    [{ id: "h1", body: `${"a".repeat(159)}${family}bc`, created_at: "2026-12-24T00:00:00Z" }],
    () => "Planner",
  );
  assert.equal(entries[0].preview, family.repeat(100));
  assert.equal(entries[1].preview, `${"a".repeat(159)}${family}`);
});

test("a blank stored source label still names where a sent message came from", async () => {
  const { sentEntries } = await import("../src/state/findModel.ts");
  const user = (id, parts) => ({
    kind: "block", key: id, nested: false, thinking: false,
    block: { kind: "user", id, turnId: id, at: "2026-12-24T00:00:00Z", seq: 1, message: { parts } },
  });
  const entries = sentEntries([
    user("a", [{ type: "system_row", kind: "schedule", text: "   " }, { type: "text", text: "run it" }]),
    user("b", [{ type: "thread_message", message_id: "m", from_title: "  ", purpose: "note", body: "hi" }]),
    user("c", [{ type: "system_row", kind: "coordinator_setup", text: "" }]),
    user("d", [{ type: "thread_message", message_id: "m2", from_title: " Planner ", purpose: "note", body: "hi" }]),
  ]);
  assert.deepEqual(entries.map((e) => [e.source, e.mine]), [
    ["Schedule", false],
    ["From another thread", false],
    ["Koko", false],
    ["From Planner", false],
  ]);
});
