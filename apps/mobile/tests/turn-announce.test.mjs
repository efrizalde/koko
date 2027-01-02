import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeSpokenStatusLevel,
  serializeSpokenStatusLevel,
  TurnAnnouncer,
} from "../src/state/turnAnnounceModel.ts";

const open = { title: "Fix login", background: false, silenced: false };
const behind = { title: "Fix login", background: true, silenced: false };
const at = (level) => new TurnAnnouncer(() => level);
const event = (payload) => ({ thread_id: "t1", ...payload });
const message = (text) =>
  event({ kind: "assistant_message_completed", origin: { kind: "root" }, text });
const tool = (name, input = {}) =>
  event({ kind: "tool_call_started", call: { id: "c1", name, input }, origin: { kind: "root" } });

test("status speaks started, waiting, finished, and failed, and nothing else", () => {
  const a = at("status");
  assert.deepEqual(a.handle(event({ kind: "turn_started" }), open), ["Agent started."]);
  assert.deepEqual(a.handle(message("Working on it."), open), []);
  assert.deepEqual(a.handle(tool("Read", { file_path: "/tmp/x.ts" }), open), []);
  assert.equal(a.flushStep("t1"), null);
  assert.deepEqual(a.handle(event({ kind: "approval_requested" }), open), ["Needs approval."]);
  assert.deepEqual(a.handle(event({ kind: "user_input_requested" }), open), ["Needs your input."]);
  assert.deepEqual(a.handle(event({ kind: "turn_completed", stop_reason: "completed" }), open), [
    "Agent finished.",
  ]);
  assert.deepEqual(a.handle(event({ kind: "turn_failed" }), open), ["Agent failed."]);
});

test("off speaks nothing and reasoning never speaks at any level", () => {
  for (const level of ["off", "status", "messages", "everything"]) {
    const a = at(level);
    assert.deepEqual(
      a.handle(event({ kind: "assistant_thinking_completed", origin: { kind: "root" } }), open),
      [],
    );
    if (level === "off") assert.deepEqual(a.handle(event({ kind: "turn_started" }), open), []);
  }
});

test("messages speaks intermediates once later work lands, never the final reply", () => {
  const a = at("messages");
  assert.deepEqual(a.handle(message("First finding."), open), []);
  assert.deepEqual(a.handle(tool("Read", { file_path: "/tmp/x.ts" }), open), ["First finding."]);
  assert.deepEqual(a.handle(message("The final answer."), open), []);
  assert.deepEqual(a.handle(event({ kind: "turn_completed", stop_reason: "completed" }), open), [
    "Agent finished.",
  ]);
});

test("everything coalesces rapid steps to the latest, status supersedes a pending step", () => {
  const a = at("everything");
  a.handle(tool("Read", { file_path: "/tmp/a.ts" }), open);
  a.handle(tool("Read", { file_path: "/tmp/b.ts" }), open);
  const step = a.flushStep("t1");
  assert.match(step, /b\.ts/);
  assert.doesNotMatch(step, /a\.ts/);
  assert.equal(a.flushStep("t1"), null);
  a.handle(tool("Read", { file_path: "/tmp/c.ts" }), open);
  assert.deepEqual(a.handle(event({ kind: "approval_requested" }), open), ["Needs approval."]);
  assert.equal(a.flushStep("t1"), null);
});

test("background threads are named, snoozed and archived stay silent", () => {
  const a = at("status");
  assert.deepEqual(a.handle(event({ kind: "turn_completed" }), behind), [
    "Fix login: Agent finished.",
  ]);
  assert.deepEqual(a.handle(event({ kind: "approval_requested" }), { ...behind, title: "" }), [
    "Thread: Needs approval.",
  ]);
  assert.deepEqual(a.handle(event({ kind: "approval_requested" }), { ...behind, title: "   " }), [
    "Thread: Needs approval.",
  ]);
  assert.deepEqual(a.handle(event({ kind: "turn_failed" }), { ...behind, silenced: true }), []);
});

test("a quiet completion and an interrupted turn", () => {
  const a = at("status");
  assert.deepEqual(a.handle(event({ kind: "turn_completed", quiet: true }), open), []);
  assert.deepEqual(a.handle(event({ kind: "turn_completed", stop_reason: "interrupted" }), open), [
    "Agent stopped.",
  ]);
});

test("the old switch migrates, unknown values fall back to status", () => {
  assert.equal(normalizeSpokenStatusLevel("on"), "status");
  assert.equal(normalizeSpokenStatusLevel(true), "status");
  assert.equal(normalizeSpokenStatusLevel("off"), "off");
  assert.equal(normalizeSpokenStatusLevel(false), "off");
  assert.equal(normalizeSpokenStatusLevel("messages"), "messages");
  assert.equal(normalizeSpokenStatusLevel("everything"), "everything");
  assert.equal(normalizeSpokenStatusLevel(null), "status");
  assert.equal(normalizeSpokenStatusLevel("loud"), "status");
  assert.equal(serializeSpokenStatusLevel("everything"), "everything");
});

test("a pending step belongs to its thread, not the latest event", () => {
  const a = at("everything");
  const other = { title: "Ship it", background: true, silenced: false };
  const toolOn = (thread_id, name) => ({
    thread_id,
    kind: "tool_call_started",
    call: { id: "c1", name: "Read", input: { file_path: `/tmp/${name}.ts` } },
    origin: { kind: "root" },
  });
  a.handle(toolOn("t1", "alpha"), open);
  a.handle(toolOn("t2", "beta"), other);
  assert.match(a.flushStep("t1"), /alpha\.ts/);
  assert.match(a.flushStep("t2"), /^Ship it: .*beta\.ts/);
  // Another thread finishing does not drop this thread's waiting step.
  a.handle(toolOn("t1", "gamma"), open);
  a.handle({ thread_id: "t2", kind: "turn_completed" }, other);
  assert.match(a.flushStep("t1"), /gamma\.ts/);
  // Its own status event still supersedes it.
  a.handle(toolOn("t1", "delta"), open);
  a.handle(event({ kind: "approval_requested" }), open);
  assert.equal(a.flushStep("t1"), null);
});

test("a step waiting when its thread goes silent or the level drops never speaks", () => {
  let level = "everything";
  const a = new TurnAnnouncer(() => level);
  a.handle(tool("Read", { file_path: "/tmp/a.ts" }), open);
  a.handle(tool("Read", { file_path: "/tmp/b.ts" }), { ...open, silenced: true });
  assert.equal(a.flushStep("t1"), null);
  a.handle(tool("Read", { file_path: "/tmp/c.ts" }), open);
  level = "status";
  assert.equal(a.flushStep("t1"), null);
});

test("lowering the level mid-turn drops a held message instead of speaking it beside status", () => {
  let level = "messages";
  const a = new TurnAnnouncer(() => level);
  a.handle(message("First finding."), open);
  level = "status";
  assert.deepEqual(a.handle(event({ kind: "approval_requested" }), open), ["Needs approval."]);
  level = "messages";
  assert.deepEqual(a.handle(event({ kind: "user_input_requested" }), open), ["Needs your input."]);
});

test("turning spoken status off drops a held message and a waiting step", () => {
  let level = "messages";
  const a = new TurnAnnouncer(() => level);
  a.handle(message("First finding."), open);
  level = "off";
  assert.deepEqual(a.handle(event({ kind: "approval_requested" }), open), []);
  level = "status";
  assert.deepEqual(a.handle(event({ kind: "approval_requested" }), open), ["Needs approval."]);
  level = "everything";
  a.handle(tool("Read", { file_path: "/tmp/a.ts" }), open);
  level = "off";
  a.handle(event({ kind: "turn_started" }), open);
  level = "everything";
  assert.equal(a.flushStep("t1"), null);
});
