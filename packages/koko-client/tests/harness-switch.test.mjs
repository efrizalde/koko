import assert from "node:assert/strict";
import test from "node:test";
import { armedHarnessSwitch, armedHarnessSwitchLabel, harnessSwitchDetails, harnessSwitchExecuting, harnessSwitchNotice, harnessSwitchProgressLabel, nextTurnListLabel, pendingNextTurn, pendingNextTurnLabel } from "../src/harnessSwitch.ts";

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
});

test("the pending line names only what changes, never a raw id", () => {
  const names = {
    account: (provider) => ({ default: "CLI account", "acct-1": "Work" })[provider.instance],
    model: (model) => ({ opus: "Opus 5.5", sonnet: "Sonnet 5.5" })[model],
    effort: (effort) => ({ low: "Low", high: "High" })[effort],
  };
  const current = { ...thread, model: "opus", effort: "high" };
  const label = (pick) => pendingNextTurnLabel(current, { provider: current.provider, model: "opus", effort: "high", ...pick }, names);
  const work = { kind: "claude-code", instance: "acct-1" };
  assert.equal(label({ model: "sonnet" }), "Next message: Opus 5.5 → Sonnet 5.5");
  assert.equal(label({ effort: "low" }), "Next message: effort High → Low");
  assert.equal(label({ model: "sonnet", effort: "low" }), "Next message: Opus 5.5 · High → Sonnet 5.5 · Low");
  assert.equal(label({ provider: work }), "Next message: CLI account → Work");
  assert.equal(label({ provider: work, model: "sonnet" }), "Next message: Opus 5.5 → Sonnet 5.5, CLI account → Work");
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

test("the list line names the pending pick and clears once it runs (#496)", () => {
  const listed = { provider: { kind: "claude-code", instance: "default" }, model: "opus", effort: "high" };
  const label = (next_turn_target) => nextTurnListLabel({ ...listed, next_turn_target });
  assert.equal(label(null), null);
  assert.equal(label(undefined), null);
  assert.equal(label({ provider: listed.provider, model: "sonnet", effort: "high" }), "Next: sonnet");
  assert.equal(label({ provider: { kind: "codex", instance: "default" }, model: "gpt-x" }), "Next: Codex");
  assert.equal(label({ provider: listed.provider, model: "opus", effort: "low" }), "Next: low effort");
  assert.equal(label({ provider: { kind: "claude-code", instance: "work" }, model: "opus", effort: "high" }), "Next: another account");
  // The send consumed the pick: the thread runs it now, so no line.
  assert.equal(label({ provider: listed.provider, model: "opus", effort: "high" }), null);
});

test("switching between two ACP agents arms a harness switch and uses real names", () => {
  const copilot = { provider: { kind: "acp", instance: "copilot" }, coordinator_project_id: null };
  const goose = { provider: { kind: "acp", instance: "goose" }, model: "default", effort: null };
  const names = (provider) => ({ copilot: "GitHub Copilot", goose: "Goose" })[provider.instance] ?? provider.kind;
  assert.equal(armedHarnessSwitch(copilot, goose), goose);
  assert.equal(armedHarnessSwitch(copilot, { provider: { kind: "acp", instance: "copilot" } }), null);
  assert.equal(
    armedHarnessSwitchLabel(copilot, goose, names),
    "Switch to Goose (default) on send. GitHub Copilot writes a handoff first.",
  );
  assert.equal(
    harnessSwitchProgressLabel({ ...goose, model: null }, names),
    "Switching to Goose. Writing the handoff…",
  );
  assert.equal(
    nextTurnListLabel({ provider: copilot.provider, model: null, effort: null, next_turn_target: goose }, names),
    "Next: Goose",
  );
});
