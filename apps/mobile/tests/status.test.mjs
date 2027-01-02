import assert from "node:assert/strict";
import test from "node:test";
import { childStatus, delegationStatus, runtimeStatus, taskStatus, threadStatus } from "../src/state/status.ts";

test("known statuses keep their phase, word, and activity", () => {
  assert.deepEqual(runtimeStatus("running"), { phase: "working", word: "Running", tone: "accent", active: true });
  assert.deepEqual(runtimeStatus("completed"), { phase: "done", word: "Finished", tone: "positive", active: false });
  assert.deepEqual(delegationStatus("cancelled"), { phase: "stopped", word: "Canceled", tone: "secondary", active: false });
  assert.deepEqual(taskStatus("needs_review"), { phase: "waiting", word: "Needs review", tone: "warning", active: true });
  assert.deepEqual(threadStatus("awaiting-approval"), { phase: "waiting", word: "Needs approval", tone: "warning", active: true });
});

test("a status this build does not know reads as Unknown, never missing", () => {
  const unknown = { phase: "idle", word: "Unknown", tone: "muted", active: false };
  assert.deepEqual(runtimeStatus("hibernating"), unknown);
  assert.deepEqual(delegationStatus("hibernating"), unknown);
  assert.deepEqual(taskStatus("hibernating"), unknown);
  assert.deepEqual(childStatus({ status: "idle", delegation: { status: "hibernating" } }), unknown);
  assert.deepEqual(childStatus({ status: "idle", subagent: { status: "hibernating" } }), unknown);
});
