import assert from "node:assert/strict";
import test from "node:test";
import { DraftChoiceTracker } from "../src/state/draftDefaultsModel.ts";

// The draft as it stands before the saved defaults finish loading, and the
// defaults the computer answers with.
const initial = () => ({
  projectId: "",
  provider: "claude-code",
  instance: "default",
  model: "",
  effort: "",
  permission: "supervised",
  worktree: true,
  baseBranch: "",
});
const defaults = {
  projectId: "",
  provider: "codex",
  instance: "default",
  model: "gpt-default",
  effort: "",
  permission: "auto",
  worktree: false,
  baseBranch: "",
};

test("a project picked while defaults load survives their arrival", () => {
  const tracker = new DraftChoiceTracker();
  // The load starts, the person picks a project, then the defaults land.
  const draft = { ...initial(), projectId: "picked-project" };
  tracker.mark({ projectId: "picked-project", baseBranch: "" });
  const next = tracker.applyDefaults(draft, defaults);
  assert.equal(next.projectId, "picked-project");
  // Untouched fields still take the loaded defaults.
  assert.equal(next.provider, "codex");
  assert.equal(next.model, "gpt-default");
  assert.equal(next.permission, "auto");
  assert.equal(next.worktree, false);
});

test("provider, model, permission and worktree choices each win field by field", () => {
  const tracker = new DraftChoiceTracker();
  const draft = {
    ...initial(),
    provider: "opencode",
    instance: "work",
    model: "chosen-model",
    effort: "high",
    permission: "full-access",
    worktree: true,
  };
  tracker.mark({
    provider: "opencode",
    instance: "work",
    model: "chosen-model",
    effort: "high",
    permission: "full-access",
    worktree: true,
  });
  const next = tracker.applyDefaults(draft, defaults);
  assert.equal(next.provider, "opencode");
  assert.equal(next.instance, "work");
  assert.equal(next.model, "chosen-model");
  assert.equal(next.effort, "high");
  assert.equal(next.permission, "full-access");
  // Chosen back to the value the draft already showed: still a choice.
  assert.equal(next.worktree, true);
});

test("with no choice made, defaults apply unchanged, including on reconnect", () => {
  const tracker = new DraftChoiceTracker();
  const first = tracker.applyDefaults(initial(), defaults);
  assert.deepEqual(first, { ...initial(), ...defaults });
  // A reconnect loads defaults again; nothing was chosen in between, and
  // applying defaults does not itself count as a choice.
  const changed = { ...defaults, provider: "claude-code", model: "other", worktree: true };
  const second = tracker.applyDefaults(first, changed);
  assert.equal(second.provider, "claude-code");
  assert.equal(second.model, "other");
  assert.equal(second.worktree, true);
});

test("resetting after a send lets the next fresh draft take defaults whole", () => {
  const tracker = new DraftChoiceTracker();
  tracker.mark({ projectId: "picked-project", provider: "opencode" });
  const kept = tracker.applyDefaults(
    { ...initial(), projectId: "picked-project", provider: "opencode" },
    defaults,
  );
  assert.equal(kept.projectId, "picked-project");
  assert.equal(kept.provider, "opencode");
  tracker.reset();
  const fresh = tracker.applyDefaults(initial(), defaults);
  assert.deepEqual(fresh, { ...initial(), ...defaults });
});
