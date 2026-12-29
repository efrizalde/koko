import assert from "node:assert/strict";
import test from "node:test";
import {
  isThreadsSessionProgress,
  sessionProgressLabel,
  sessionProgressProviderName,
} from "./sessionProgress.ts";

test("labels built-in providers for starting and waking phases", () => {
  const cases = [
    ["antigravity", "Antigravity"],
    ["codex", "Codex"],
    ["claude-code", "Claude Code"],
    ["opencode", "OpenCode"],
    ["pi", "pi"],
    ["omp", "Oh My Pi"],
    ["cursor", "Cursor"],
    ["grok-build", "Grok Build"],
    ["muse", "Muse Code"],
  ] as const;

  for (const [provider, name] of cases) {
    assert.equal(sessionProgressProviderName({ provider }), name);
    assert.equal(sessionProgressLabel({ provider, phase: "starting" }), `Starting ${name}`);
    assert.equal(sessionProgressLabel({ provider, phase: "waking" }), `Waking up ${name}`);
  }
});

test("uses custom ACP agent name when present and falls back to ACP agent", () => {
  assert.equal(
    sessionProgressLabel({ provider: "acp", provider_name: "Gemini CLI", phase: "waking" }),
    "Waking up Gemini CLI",
  );
  assert.equal(
    sessionProgressLabel({ provider: "acp", provider_name: "  ", phase: "starting" }),
    "Starting ACP agent",
  );
  assert.equal(
    sessionProgressLabel({ provider: "acp", provider_name: null, phase: "waking" }),
    "Waking up ACP agent",
  );
});

test("validates session progress notification payloads", () => {
  assert.equal(
    isThreadsSessionProgress({
      thread_id: "t-1",
      turn_id: "turn-1",
      provider: "antigravity",
      phase: "waking",
    }),
    true,
  );
  assert.equal(
    isThreadsSessionProgress({
      thread_id: "t-1",
      turn_id: "turn-1",
      provider: "acp",
      provider_name: "Gemini CLI",
      phase: "starting",
      finished: true,
    }),
    true,
  );
  assert.equal(isThreadsSessionProgress(null), false);
  assert.equal(
    isThreadsSessionProgress({
      thread_id: "t-1",
      turn_id: "turn-1",
      provider: "codex",
      phase: "booting",
    }),
    false,
  );
  assert.equal(
    isThreadsSessionProgress({
      thread_id: "t-1",
      provider: "codex",
      phase: "starting",
    }),
    false,
  );
});
