import assert from "node:assert/strict";
import test from "node:test";
import { armedHarnessSwitch, armedHarnessSwitchLabel, harnessSwitchDetails, harnessSwitchNotice } from "../src/harnessSwitch.ts";

const thread = { provider: { kind: "claude-code", instance: "default" }, coordinator_project_id: null };
const target = { provider: { kind: "codex", instance: "default" }, model: "gpt-x", effort: null };

test("another harness arms; same harness, account change, and Coordinator do not", () => {
  assert.equal(armedHarnessSwitch(thread, target), target);
  assert.equal(armedHarnessSwitch(thread, { provider: { kind: "claude-code", instance: "work" } }), null);
  assert.equal(armedHarnessSwitch({ ...thread, coordinator_project_id: "p1" }, target), null);
  assert.equal(armedHarnessSwitch(thread, null), null);
  assert.match(armedHarnessSwitchLabel(thread, target), /Switch to Codex \(gpt-x\) on send\. Claude Code writes a handoff first\./);
});

test("the switch record parses only with a summary, and details name its source", () => {
  const notice = harnessSwitchNotice({
    kind: "harness_switch",
    from: thread.provider,
    to: target.provider,
    summary: "## Goal\nShip it",
    source: "transcript",
    facts: "- Permission mode: Automatic\n",
  });
  assert.ok(notice);
  assert.match(harnessSwitchDetails(notice), /derived by Koko from the transcript/);
  assert.match(harnessSwitchDetails(notice), /Ship it/);
  assert.match(harnessSwitchDetails(notice), /Carried by Koko/);
  assert.equal(harnessSwitchNotice({ kind: "harness_switch", from: thread.provider, to: target.provider }), null);
  assert.equal(harnessSwitchNotice(null), null);
});
