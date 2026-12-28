import assert from "node:assert/strict";
import test from "node:test";
import { applyIndexEvent } from "../src/state/indexProjection.ts";
import { groupInlineParts, isInlinePart } from "../src/state/inlineMessage.ts";
import {
  childIsRunning,
  childStatusWord,
  firstLine,
  hasOrchestrationParts,
  orchestrationLabel,
  resultLocation,
  resultSummary,
  sortChildren,
  threadMessageHeading,
} from "../src/state/orchestration.ts";

const thread = {
  id: "child",
  project_id: "project",
  title: "Review the diff",
  provider: { kind: "codex", instance: "default" },
  permission_mode: "supervised",
  status: "idle",
  cwd: "/tmp/project",
  pinned: false,
  created_at: "2026-10-06T00:00:00Z",
  updated_at: "2026-10-06T00:00:00Z",
  last_seq: 1,
  parent_thread_id: "parent",
};
const delegation = (status) => ({
  task_id: "task",
  operation_id: "op",
  parent_thread_id: "parent",
  depth: 1,
  role: "review",
  workspace: "shared",
  status,
  started_at: thread.created_at,
});
const message = {
  type: "thread_message",
  message_id: "m1",
  from_thread_id: "parent",
  from_title: "Planner",
  purpose: "question",
  body: "Which branch?",
};
const item = {
  task_id: "t1",
  thread_id: "child",
  title: "Review",
  provider: "codex",
  role: "review",
  status: "completed",
  result: "\n  Looks good.\nSecond line",
  workspace: "shared",
  files_touched: ["a.ts", "b.ts"],
};
const results = { type: "agent_results", items: [item] };

test("agent messages and results are not inline text and are recognised", () => {
  for (const part of [message, results]) {
    assert.equal(isInlinePart(part), false);
    assert.equal(hasOrchestrationParts({ parts: [part] }), true);
  }
  assert.equal(hasOrchestrationParts({ parts: [{ type: "text", text: "hi" }] }), false);
  const groups = groupInlineParts(
    [{ type: "text", text: "a" }, message, results].map((part, index) => ({ part, index })),
  );
  assert.deepEqual(groups.map((g) => g.inline), [true, false, false]);
});

test("a thread message names its sender and purpose", () => {
  assert.equal(threadMessageHeading(message), "Question · Planner");
  assert.equal(
    threadMessageHeading({ ...message, from_thread_id: null, from_title: "", purpose: "warning" }),
    "Warning · Koko",
  );
});

test("agent results summarise to one line with branch or file count", () => {
  assert.equal(resultSummary(item), "Looks good.");
  assert.equal(resultSummary({ ...item, result: null, error: "Boom\nstack" }), "Boom");
  assert.equal(resultSummary({ ...item, result: null, status: "running" }), "Still working");
  assert.equal(resultLocation(item), "2 files touched");
  assert.equal(resultLocation({ ...item, files_touched: ["a"] }), "1 file touched");
  assert.equal(resultLocation({ ...item, workspace: "worktree", branch: "koko/x" }), "koko/x");
  assert.equal(resultLocation({ ...item, files_touched: undefined }), "");
  assert.equal(firstLine("x".repeat(200), 10).length, 10);
  assert.equal(firstLine("🇮🇩".repeat(20), 10), `${"🇮🇩".repeat(9)}…`);
});

test("queued relays get a one-line label", () => {
  assert.equal(orchestrationLabel({ parts: [{ type: "text", text: "hi" }] }), null);
  assert.equal(orchestrationLabel({ parts: [message] }), "Question · Planner: Which branch?");
  assert.equal(orchestrationLabel({ parts: [results] }), "Agent result");
});

test("child rows use the delegation, subagent or thread status word", () => {
  assert.equal(childStatusWord({ ...thread, delegation: delegation("completed") }), "Done");
  assert.equal(childIsRunning({ ...thread, delegation: delegation("running") }), true);
  assert.equal(childIsRunning({ ...thread, delegation: delegation("failed"), status: "running" }), false);
  const subagent = { task_id: "x", root_thread_id: "parent", parent_turn_id: "t", status: "waiting" };
  assert.equal(childStatusWord({ ...thread, subagent }), "Working");
  assert.equal(childIsRunning({ ...thread, subagent }), true);
  assert.equal(childStatusWord({ ...thread, status: "awaiting-approval" }), "Needs approval");
  const later = { ...thread, id: "b", created_at: "2026-10-06T01:00:00Z" };
  assert.deepEqual(sortChildren([later, thread]).map((t) => t.id), ["child", "b"]);
});

test("delegated children stay out of the thread index like subagents", () => {
  const state = { threads: [], approvals: [], queue: [] };
  const created = (t) => ({ kind: "thread_created", thread: t, seq: 1, thread_id: t.id, at: t.created_at });
  assert.equal(applyIndexEvent(state, created({ ...thread, delegation: delegation("running") })), state);
  assert.equal(applyIndexEvent(state, created(thread)).threads.length, 1);
});

test("record threads never enter the thread index, leave it if listed, and still raise their cards", () => {
  const record = { ...thread, id: "record", inbound: { machine_id: "other", thread_id: "caller", title: "Parent on other" } };
  const created = (t) => ({ kind: "thread_created", thread: t, seq: 1, thread_id: t.id, at: t.created_at });
  const empty = { threads: [], approvals: [], queue: [] };
  assert.equal(applyIndexEvent(empty, created(record)), empty, "a record thread is never listed by a live event");
  const listed = { threads: [record], approvals: [], queue: [] };
  assert.deepEqual(applyIndexEvent(listed, { ...created(record), kind: "thread_updated" }).threads, [], "a live event removes a listed record thread");
  const approval = { id: "card", thread_id: "record" };
  const asked = applyIndexEvent(empty, { kind: "approval_requested", approval, seq: 2, thread_id: "record", at: thread.created_at });
  assert.deepEqual(asked.approvals, [approval], "its approval cards still surface for answering");
});

test("late events for an archived thread resurrect nothing in the index", () => {
  const archived = { ...thread, id: "gone", parent_thread_id: null, status: "archived", last_seq: 5 };
  const card = { id: "card", thread_id: "gone" };
  const state = { threads: [archived], approvals: [card], queue: [] };
  const at = thread.created_at;
  // A late turn end does not flip the row back to idle.
  const ended = applyIndexEvent(state, { kind: "turn_completed", seq: 6, thread_id: "gone", at, stop_reason: "completed" });
  assert.equal(ended.threads[0].status, "archived");
  // A late request raises no card.
  const asked = applyIndexEvent({ ...state, approvals: [] }, { kind: "approval_requested", seq: 7, thread_id: "gone", at, approval: card });
  assert.deepEqual(asked.approvals, []);
  // Archiving itself drops the thread's waiting cards at once.
  const live = { threads: [{ ...archived, status: "awaiting-approval" }], approvals: [card], queue: [] };
  const gone = applyIndexEvent(live, { kind: "thread_archived", seq: 8, thread_id: "gone", at });
  assert.equal(gone.threads[0].status, "archived");
  assert.deepEqual(gone.approvals, []);
});
