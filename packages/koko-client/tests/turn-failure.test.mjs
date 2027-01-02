import assert from "node:assert/strict";
import test from "node:test";
import { applyEvent, emptyThreadState, seedFromGet } from "../src/transcript.ts";
import { describeTurnFailure, providerTool } from "../src/problems.ts";

const T = "turn-1";
const AT = "2026-11-06T10:00:00Z";
const fold = (payload) => applyEvent(emptyThreadState(), { seq: 1, turn_id: T, at: AT, ...payload });
const seeded = (...transcript) => seedFromGet({ transcript, thread: { id: "t" }, last_seq: 1 }).blocks;
const endOf = (state) => state.blocks.find((block) => block.kind === "turn_end");

const KINDS = ["tool_missing", "signed_out", "permission", "offline", "conflict", "invalid_input", "not_found", "update_needed", "internal"];

test("a failed turn carries its problem into the turn end for every kind", () => {
  for (const kind of KINDS) {
    const problem = { kind, subject: "claude", detail: `${kind} detail`, retryable: true };
    const end = endOf(fold({ kind: "turn_failed", error: `${kind} detail`, problem }));
    assert.equal(end.error, `${kind} detail`);
    assert.deepEqual(end.problem, problem, kind);
  }
});

test("a failed turn reports how long it worked, from its message to the failure", () => {
  const started = applyEvent(emptyThreadState(), {
    seq: 1, turn_id: T, at: AT, kind: "turn_started", message_id: "m1", message: { parts: [{ type: "text", text: "go" }] },
  });
  const failed = applyEvent(started, { seq: 2, turn_id: T, at: "2026-11-06T10:47:30Z", kind: "turn_failed", error: "out of credits" });
  assert.equal(endOf(failed).durationMs, 47.5 * 60_000);
  // Without the turn's message in view there is nothing to measure from.
  assert.equal(endOf(fold({ kind: "turn_failed", error: "out of credits" })).durationMs, 0);
});

test("a resumed turn that fails is timed from its reopening", () => {
  let state = applyEvent(emptyThreadState(), {
    seq: 1, turn_id: T, at: AT, kind: "turn_started", message_id: "m1", message: { parts: [{ type: "text", text: "go" }] },
  });
  state = applyEvent(state, {
    seq: 2, turn_id: T, at: "2026-11-06T10:05:00Z", kind: "turn_completed", stop_reason: "completed",
    usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, cost_usd: null, duration_ms: 300_000,
  });
  state = applyEvent(state, { seq: 3, turn_id: T, at: "2026-11-06T10:30:00Z", kind: "turn_resumed" });
  state = applyEvent(state, { seq: 4, turn_id: T, at: "2026-11-06T10:32:00Z", kind: "turn_failed", error: "out of credits" });
  const ends = state.blocks.filter((block) => block.kind === "turn_end");
  assert.deepEqual(ends.map((end) => end.durationMs), [300_000, 120_000]);
});

test("a failed turn folds the usage it reported, marked partial", () => {
  const usage = { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 50, cache_write_tokens: 0 };
  const end = endOf(fold({ kind: "turn_failed", error: "boom", usage, cost_usd: 1.25 }));
  assert.deepEqual(end.usage, usage);
  assert.equal(end.costUsd, 1.25);
  assert.equal(end.partial, true);
  // The stored summary a reload seeds from carries the same figures.
  const [summary] = seeded(
    { role: "turn_summary", turn_id: T, seq: 2, stop_reason: "error", usage, cost_usd: 1.25, duration_ms: 0, at: AT, error: "boom", partial: true },
  );
  assert.deepEqual(summary.usage, usage);
  assert.equal(summary.costUsd, 1.25);
  assert.equal(summary.partial, true);
});

test("a failed turn that reported nothing shows no usage figure", () => {
  const end = endOf(fold({ kind: "turn_failed", error: "boom" }));
  assert.deepEqual(end.usage, { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });
  assert.equal(end.costUsd, null);
  assert.equal("partial" in end, false);
});

test("a failure from before problems existed projects without one", () => {
  const end = endOf(fold({ kind: "turn_failed", error: "Provider disconnected" }));
  assert.equal(end.error, "Provider disconnected");
  assert.equal("problem" in end, false);
  assert.equal(describeTurnFailure({ error: "Provider disconnected" }, { provider: "claude-code" }), null);
});

test("an error notice carries its problem, and the stored transcript rows do too", () => {
  const problem = { kind: "permission", subject: "rate_limit", detail: "429", retryable: true };
  const state = fold({ kind: "provider_notice", level: "error", text: "429", data: null, problem });
  assert.deepEqual(state.blocks.find((block) => block.kind === "notice").problem, problem);
  const [summary, noticeRow, plain] = seeded(
    { role: "turn_summary", turn_id: T, seq: 2, stop_reason: "error", usage: {}, duration_ms: 0, at: AT, error: "x", problem },
    { role: "notice", turn_id: T, seq: 3, level: "error", text: "x", at: AT, problem },
    { role: "notice", turn_id: T, seq: 4, level: "info", text: "x", at: AT },
  );
  assert.deepEqual(summary.problem, problem);
  assert.deepEqual(noticeRow.problem, problem);
  assert.equal("problem" in plain, false);
});

const failure = (problem) => ({ error: "raw text", problem: { detail: "raw text", retryable: true, ...problem } });

test("a signed-out agent says so and offers Sign in and another account without promising a resend", () => {
  const view = describeTurnFailure(failure({ kind: "signed_out", subject: "claude" }), { provider: "claude-code", instance: "work" });
  assert.equal(view.title, "Claude Code is signed out");
  assert.equal(view.body, "Sign in, then send your message again.");
  assert.deepEqual(view.action, { id: "sign_in", label: "Sign in", params: { provider: "claude", instance: "work" } });
  assert.deepEqual(view.secondary, { id: "use_another_account", label: "Use another account", params: { provider: "claude" } });
  assert.equal(view.detail, "raw text");
  assert.equal(describeTurnFailure(failure({ kind: "signed_out", subject: "codex" }), { provider: "codex", machine: "SatyaMas" }).title, "Codex is signed out on SatyaMas");
});

test("rate limits, a lost connection and an old agent name the agent and what to do", () => {
  const limit = describeTurnFailure(failure({ kind: "permission", subject: "rate_limit" }), { provider: "codex" });
  assert.equal(limit.title, "Codex reached its usage limit");
  assert.equal(limit.action.id, "use_another_account");
  const timedLimit = describeTurnFailure(
    failure({
      kind: "permission",
      subject: "rate_limit",
      hint: "Your limit resets at 2026-11-22 11:00 UTC. Switch to another account or model, or send your message again then.",
    }),
    { provider: "antigravity" },
  );
  assert.equal(timedLimit.title, "Antigravity reached its usage limit");
  assert.match(timedLimit.body, /^Your limit resets at 2026-11-22 11:00 UTC\./);
  const badModel = describeTurnFailure(
    failure({
      kind: "not_found",
      subject: "antigravity",
      retryable: false,
    }),
    { provider: "antigravity" },
  );
  assert.equal(badModel.title, "Antigravity couldn't use this model");
  assert.equal(badModel.body, "Choose another model, then send your message again.");
  assert.deepEqual(badModel.action, { id: "choose_model", label: "Choose another model", params: { provider: "antigravity" } });
  assert.equal(badModel.retryable, false);
  const badModelPhone = describeTurnFailure(
    failure({
      kind: "not_found",
      subject: "antigravity",
      retryable: false,
    }),
    { provider: "antigravity", phone: true },
  );
  assert.equal(badModelPhone.title, "Antigravity couldn't use this model");
  assert.equal(badModelPhone.body, "Choose another model, then send your message again.");
  assert.equal(badModelPhone.action, undefined);
  const network = describeTurnFailure(failure({ kind: "offline", subject: "network" }), { provider: "cursor" });
  assert.equal(network.title, "Couldn't reach Cursor");
  assert.equal(network.action.id, "retry");
  const old = describeTurnFailure(failure({ kind: "update_needed", subject: "claude" }), { provider: "claude-code" });
  assert.equal(old.title, "Update Claude Code");
  assert.deepEqual(old.action, { id: "update_agent", label: "Update Claude Code", params: { provider: "claude" } });
});

test("a temporary network-edge block names the block, keeps the login fine and offers no sign-in", () => {
  const view = describeTurnFailure(failure({ kind: "offline", subject: "network_edge" }), { provider: "claude-code" });
  assert.equal(view.title, "Claude Code was temporarily blocked by the network");
  assert.match(view.body, /not a login problem: your login is fine/);
  assert.match(view.body, /Send a message to continue/);
  assert.equal(view.action.id, "retry");
  const codex = describeTurnFailure(failure({ kind: "offline", subject: "network_edge" }), { provider: "codex", phone: true });
  assert.equal(codex.title, "Codex was temporarily blocked by the network");
  assert.equal(codex.action, undefined);
});

test("a request refused for its size says the follow-up continues without the attachments", () => {
  const view = describeTurnFailure(failure({ kind: "invalid_input", subject: "request_too_large", retryable: false }), {
    provider: "claude-code",
  });
  assert.equal(view.title, "The request was too large");
  assert.equal(view.body, "Send a follow-up and Koko will continue this thread without resending the oversized attachments.");
  assert.equal(view.action, undefined, "no retry button resends the oversized request");
  assert.equal(view.retryable, false);
  const phone = describeTurnFailure(failure({ kind: "invalid_input", subject: "request_too_large", retryable: false }), {
    provider: "claude-code",
    phone: true,
  });
  assert.equal(phone.title, view.title);
  assert.equal(phone.action, undefined);
});

test("a missing agent offers the installer and an unnamed failure still reads as words", () => {
  const missing = describeTurnFailure(failure({ kind: "tool_missing", subject: "codex" }), { provider: "codex" });
  assert.equal(missing.title, "Install Codex to send your message");
  assert.deepEqual(missing.action, { id: "install_tool", label: "Install Codex", params: { tool: "codex" } });
  const unnamed = describeTurnFailure(failure({ kind: "internal" }), { provider: "grok-build" });
  assert.equal(unnamed.title, "Grok Build stopped before it could answer");
  assert.equal(unnamed.detail, "raw text");
  for (const view of [missing, unnamed]) assert.doesNotMatch(`${view.title} ${view.body}`, /Error|RPC|invalid params|not found:/);
});

test("a message written but never acknowledged offers no retry and says to check first", () => {
  const view = describeTurnFailure(
    failure({ kind: "internal", subject: "outcome_unknown", retryable: false }),
    { provider: "codex" },
  );
  assert.equal(view.title, "Codex may have already run this message");
  assert.match(view.body, /may already have run, attachments included/);
  assert.match(view.body, /Check the thread and your files/);
  assert.equal(view.action, undefined, "no one-click retry could duplicate the run");
  assert.equal(view.retryable, false);
  const phone = describeTurnFailure(failure({ kind: "internal", subject: "outcome_unknown", retryable: false }), {
    provider: "codex",
    phone: true,
  });
  assert.equal(phone.title, view.title);
  assert.equal(phone.action, undefined);
  // A definite rejection still offers its fix.
  const network = describeTurnFailure(failure({ kind: "offline", subject: "network" }), { provider: "codex" });
  assert.equal(network.action.id, "retry");
});

test("every harness has a tool name the daemon's subjects use", () => {
  assert.deepEqual(
    ["claude-code", "codex", "opencode", "pi", "omp", "cursor", "antigravity", "grok-build", "muse"].map(providerTool),
    ["claude", "codex", "opencode", "pi", "omp", "cursor", "antigravity", "grok", "muse"],
  );
});

test("a phone is told what to do on the computer and gets no buttons", () => {
  const view = describeTurnFailure(failure({ kind: "signed_out", subject: "claude" }), { provider: "claude-code", machine: "SatyaMas", phone: true });
  assert.equal(view.title, "Claude Code is signed out on SatyaMas");
  assert.equal(view.body, "Sign in on SatyaMas, then send your message again.");
  assert.equal(view.action, undefined);
  assert.equal(view.secondary, undefined);
  assert.equal(describeTurnFailure(failure({ kind: "permission", subject: "rate_limit" }), { provider: "codex", phone: true }).body, "Wait for the limit to reset, or switch accounts on your computer, then send your message again.");
  assert.equal(describeTurnFailure({ error: "x" }, { provider: "codex", phone: true }), null);
});
