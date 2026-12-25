import assert from "node:assert/strict";
import test from "node:test";
import { armedHarnessSwitch, armedHarnessSwitchLabel, harnessSwitchDetails, harnessSwitchExecuting, harnessSwitchNotice, harnessSwitchProgressLabel, pendingNextTurn, pendingNextTurnLabel } from "../src/harnessSwitch.ts";

const thread = { provider: { kind: "claude-code", instance: "default" }, coordinator_project_id: null };
const target = { provider: { kind: "codex", instance: "default" }, model: "gpt-x", effort: null };

test("another harness arms; same harness, account change, and Coordinator do not", () => {
  assert.equal(armedHarnessSwitch(thread, target), target);
  assert.equal(armedHarnessSwitch(thread, { provider: { kind: "claude-code", instance: "work" } }), null);
  assert.equal(armedHarnessSwitch({ ...thread, coordinator_project_id: "p1" }, target), null);
  assert.equal(armedHarnessSwitch(thread, null), null);
  assert.match(armedHarnessSwitchLabel(thread, target), /Switch to Codex \(gpt-x\) on send\. Claude Code writes a handoff first\./);
});

test("a pending next-turn pick shows current and next distinctly (#496)", () => {
  const current = { ...thread, model: "opus", effort: "high" };
  const pick = { provider: { kind: "claude-code", instance: "work" }, model: "sonnet", effort: "low" };
  // The daemon decides pending, so a same-harness model or account pick shows.
  assert.equal(pendingNextTurn(current, { target: pick, pending_next_turn: true }), pick);
  assert.equal(pendingNextTurn(current, { target: pick, pending_next_turn: false }), null);
  assert.equal(pendingNextTurn({ ...current, coordinator_project_id: "p1" }, { target: pick, pending_next_turn: true }), null);
  assert.equal(pendingNextTurn(current, null), null);
  // Older daemons report no flag: only an armed harness switch shows.
  assert.equal(pendingNextTurn(current, { target: pick }), null);
  assert.equal(pendingNextTurn(current, { target }), target);
  assert.equal(
    pendingNextTurnLabel(current, pick),
    "Next message: Claude Code · work (sonnet · low). Current: Claude Code (opus · high).",
  );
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

test("the switch reads as executing only while its send is in flight", () => {
  assert.equal(harnessSwitchExecuting([{ delivery: "send", state: "sending" }]), true);
  // A steer joins the running turn; it never executes the switch.
  assert.equal(harnessSwitchExecuting([{ delivery: "steer", state: "sending" }]), false);
  // Settled sends are done executing: the row goes back to armed or away.
  for (const state of ["accepted", "waiting", "waiting_update", "failed"]) {
    assert.equal(harnessSwitchExecuting([{ delivery: "send", state }]), false, state);
  }
  assert.equal(harnessSwitchExecuting([]), false);
  assert.equal(harnessSwitchProgressLabel(target), "Switching to Codex (gpt-x). Writing the handoff…");
  assert.equal(harnessSwitchProgressLabel({ ...target, model: null }), "Switching to Codex. Writing the handoff…");
});
