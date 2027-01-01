import test from "node:test";
import assert from "node:assert/strict";
import { folderSharedWithRunningThread, rewindOutcomeText } from "../src/rewind.ts";
import { applyEvent, discardedTurnIds, emptyThreadState, rewoundTurnIds } from "../src/transcript.ts";

const thread = (id, cwd, status) => ({ id, cwd, status });

test("a running thread in the same folder blocks a file restore offer", () => {
  const mine = thread("a", "/work/app", "idle");
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/app", "running")], mine), true);
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/app", "awaiting-approval")], mine), true);
});

test("idle threads and other folders do not block", () => {
  const mine = thread("a", "/work/app", "idle");
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/app", "idle")], mine), false);
  assert.equal(folderSharedWithRunningThread([mine, thread("b", "/work/other", "running")], mine), false);
  assert.equal(folderSharedWithRunningThread([mine], mine), false);
});

test("outcome text names files and conversation honestly", () => {
  assert.equal(
    rewindOutcomeText(true, "forked"),
    "Files restored to before this message. Later messages left the conversation.",
  );
  assert.equal(
    rewindOutcomeText(false, "fresh-session"),
    "Files kept as they are. The next reply starts a fresh session with the kept history.",
  );
  assert.equal(
    rewindOutcomeText(false, "unchanged"),
    "Files kept as they are. The agent's session still holds the rewound turns.",
  );
});

const user = (turnId, seq) => ({ kind: "user", id: `u:${turnId}`, turnId, at: "", seq, message: { parts: [] } });
const reverted = (turnId, seq, filesRestored) => ({
  kind: "reverted",
  id: `revert:${seq}`,
  turnId,
  at: "",
  seq,
  commit: "c",
  filesRestored,
  conversation: "forked",
});

test("a conversation-only rewind rewinds turns without discarding their files", () => {
  const blocks = [user("t1", 1), user("t2", 2), reverted("t2", 3, false)];
  assert.deepEqual([...rewoundTurnIds(blocks)], ["t2"]);
  assert.deepEqual([...discardedTurnIds(blocks)], []);
});

test("a file-restoring rewind discards the target and later turns that already ran", () => {
  const blocks = [user("t1", 1), user("t2", 2), reverted("t1", 3, true), user("t3", 4)];
  assert.deepEqual([...discardedTurnIds(blocks)].sort(), ["t1", "t2"]);
  assert.deepEqual([...rewoundTurnIds(blocks)].sort(), ["t1", "t2"]);
});

test("assistant output recorded after a rewind for a removed turn never reappears", () => {
  const at = "2026-09-03T00:00:00Z";
  const root = { kind: "root" };
  const events = [
    { seq: 1, turn_id: "t1", at, kind: "turn_started", message_id: "u1", message: { parts: [{ type: "text", text: "one" }] } },
    { seq: 2, turn_id: "t1", at, kind: "assistant_message_completed", message_id: "m1", origin: root, text: "kept", thinking: null },
    { seq: 3, turn_id: "t2", at, kind: "turn_started", message_id: "u2", message: { parts: [{ type: "text", text: "two" }] } },
    { seq: 4, turn_id: "t2", at, kind: "assistant_text_delta", message_id: "m2", origin: root, delta: "rolled back" },
    { seq: 5, turn_id: "t2", at, kind: "tool_call_started", call: { id: "late-app", name: "app", input: null }, origin: root },
    { seq: 6, turn_id: "t2", at, kind: "workspace_reverted", to_turn_id: "t2", commit: "", files_restored: false, conversation: "forked", removed_turn_ids: ["t2"] },
    // In flight when the rewind committed, written after it: explicit,
    // unscoped, and a completion reusing the replacement's message id.
    { seq: 7, turn_id: "t2", at, kind: "assistant_text_delta", message_id: "m2", origin: root, delta: " resurrect" },
    { seq: 8, turn_id: "t2", at, kind: "mcp_app_attached", tool_call_id: "late-app", app: { id: "a1" } },
    { seq: 9, turn_id: null, at, kind: "assistant_text_delta", message_id: "m2", origin: root, delta: " unscoped" },
    { seq: 10, turn_id: "t3", at, kind: "turn_started", message_id: "u3", message: { parts: [{ type: "text", text: "two, edited" }] } },
    { seq: 11, turn_id: "t3", at, kind: "assistant_text_delta", message_id: "m2", origin: root, delta: "replacement" },
    { seq: 12, turn_id: "t2", at, kind: "assistant_message_completed", message_id: "m2", origin: root, text: "", thinking: null },
    { seq: 13, turn_id: "t3", at, kind: "assistant_message_completed", message_id: "m2", origin: root, text: "replacement", thinking: null },
    { seq: 14, turn_id: "t2", at, kind: "async_questions_requested", request: { id: "late-question", questions: [] } },
    { seq: 15, turn_id: "t3", at, kind: "async_questions_requested", request: { id: "replacement-question", questions: [] } },
    { seq: 16, turn_id: "t2", at, kind: "approval_requested", approval: { id: "late-approval" } },
    { seq: 17, turn_id: "t3", at, kind: "approval_requested", approval: { id: "replacement-approval" } },
    { seq: 18, turn_id: "t2", at, kind: "browser_open_requested", request: { id: "late-page", url: "https://example.com/late", host: "example.com" } },
    { seq: 19, turn_id: "t3", at, kind: "browser_open_requested", request: { id: "replacement-page", url: "https://example.com/replacement", host: "example.com" } },
    { seq: 20, turn_id: "t2", at, kind: "html_published", visual: { id: "late-visual", title: "Late", height: 300 } },
    { seq: 21, turn_id: "t3", at, kind: "html_published", visual: { id: "replacement-visual", title: "Replacement", height: 300 } },
    { seq: 22, turn_id: "t2", at, kind: "image_received", id: "late-image", origin: root, source: "data:image/png;base64,AA==", media: null },
    { seq: 23, turn_id: "t3", at, kind: "image_received", id: "replacement-image", origin: root, source: "data:image/png;base64,AA==", media: null },
    { seq: 24, turn_id: "t3", at, kind: "tool_call_started", call: { id: "kept-app", name: "app", input: null }, origin: root },
    { seq: 25, turn_id: "t3", at, kind: "mcp_app_attached", tool_call_id: "kept-app", app: { id: "a2" } },
  ];
  let state = emptyThreadState();
  for (const event of events) state = applyEvent(state, event);
  assert.equal(state.lastSeq, 25, "the cursor advances past skipped events");
  const texts = state.blocks.filter((block) => block.kind === "assistant").map((block) => [block.turnId, block.text]);
  assert.deepEqual(texts, [["t1", "kept"], ["t2", "rolled back"], ["t3", "replacement"]]);
  assert.deepEqual(state.pendingQuestions.map((request) => request.id), ["replacement-question"], "a late async question for the removed turn does not return");
  assert.deepEqual(state.pendingApprovals.map((a) => a.id), ["replacement-approval"], "a late approval request for the removed turn does not return");
  const approvals = state.blocks.filter((block) => block.kind === "approval").map((block) => [block.turnId, block.approval.id]);
  assert.deepEqual(approvals, [["t3", "replacement-approval"]]);
  const pages = state.blocks.filter((block) => block.kind === "browser_open").map((block) => [block.turnId, block.id]);
  assert.deepEqual(pages, [["t3", "replacement-page"]], "a late page request for the removed turn does not return");
  const visuals = state.blocks.filter((block) => block.kind === "visual").map((block) => [block.turnId, block.id]);
  assert.deepEqual(visuals, [["t3", "replacement-visual"]], "a late visual for the removed turn does not return");
  const images = state.blocks.filter((block) => block.kind === "image").map((block) => [block.turnId, block.id]);
  assert.deepEqual(images, [["t3", "replacement-image"]], "a late image for the removed turn does not return");
  const apps = state.blocks.filter((block) => block.kind === "tool" && block.mcpApp).map((block) => block.call.id);
  assert.deepEqual(apps, ["kept-app"], "a late app attachment for the removed turn does not return");
});
