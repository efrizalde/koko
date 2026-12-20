import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeSpokenStatus,
  serializeSpokenStatus,
  spokenStatusLine,
} from "../src/state/turnAnnounceModel.ts";

const open = { title: "Fix login", background: false, silenced: false };
const behind = { title: "Fix login", background: true, silenced: false };

test("status events speak, the open thread unnamed", () => {
  assert.equal(spokenStatusLine({ kind: "turn_started" }, open), "Agent started.");
  assert.equal(spokenStatusLine({ kind: "approval_requested" }, open), "Needs approval.");
  assert.equal(spokenStatusLine({ kind: "user_input_requested" }, open), "Needs your input.");
  assert.equal(spokenStatusLine({ kind: "turn_completed" }, open), "Agent finished.");
  assert.equal(
    spokenStatusLine({ kind: "turn_completed", stop_reason: "interrupted" }, open),
    "Agent stopped.",
  );
  assert.equal(spokenStatusLine({ kind: "turn_failed" }, open), "Agent failed.");
});

test("background threads are named", () => {
  assert.equal(
    spokenStatusLine({ kind: "turn_completed" }, behind),
    "Fix login: Agent finished.",
  );
  assert.equal(
    spokenStatusLine({ kind: "approval_requested" }, { ...behind, title: "" }),
    "Thread: Needs approval.",
  );
});

test("quiet, silenced, and non-status events stay silent", () => {
  assert.equal(spokenStatusLine({ kind: "turn_completed", quiet: true }, open), null);
  assert.equal(
    spokenStatusLine({ kind: "turn_failed" }, { ...behind, silenced: true }),
    null,
  );
  assert.equal(spokenStatusLine({ kind: "assistant_message_completed" }, open), null);
  assert.equal(spokenStatusLine({ kind: "tool_call_started" }, open), null);
});

test("the stored choice defaults on, only an explicit off is off", () => {
  assert.equal(normalizeSpokenStatus(null), true);
  assert.equal(normalizeSpokenStatus("on"), true);
  assert.equal(normalizeSpokenStatus("junk"), true);
  assert.equal(normalizeSpokenStatus("off"), false);
  assert.equal(serializeSpokenStatus(true), "on");
  assert.equal(serializeSpokenStatus(false), "off");
});
