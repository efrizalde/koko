import assert from "node:assert/strict";
import test from "node:test";
import {
  findPromptProject,
  projectSwitchPatch,
  promptLinkToast,
  promptLinkWaits,
  providerSwitchPatch,
  shortRepoName,
} from "../src/state/promptLinkModel.ts";

const projects = [
  { id: "p1", name: "koko", path: "/Users/efri/dev/koko" },
  { id: "p2", name: "site", path: "/Users/efri/dev/site" },
];

test("cold start waits for the first projects and spaces load before resolving a repo", () => {
  assert.equal(promptLinkWaits("koko", false, false), true);
  assert.equal(promptLinkWaits("koko", true, false), true);
  assert.equal(promptLinkWaits("koko", false, true), true);
  assert.equal(promptLinkWaits("koko", true, true), false);
  // Loaded and genuinely empty resolves at once instead of waiting forever.
  assert.equal(findPromptProject([], "koko"), undefined);
  // A link with no repo never waits on the lists.
  assert.equal(promptLinkWaits(undefined, false, false), false);
});

test("a repo resolves by id, name, or path, and not outside the given list", () => {
  assert.equal(findPromptProject(projects, "P1")?.id, "p1");
  assert.equal(findPromptProject(projects, "Koko")?.id, "p1");
  assert.equal(findPromptProject(projects, "/users/efri/dev/koko")?.id, "p1");
  assert.equal(findPromptProject(projects, "dev/koko")?.id, "p1");
  // The route passes the active space list, so a project in another space
  // is missing here and the draft opens without it.
  assert.equal(findPromptProject([projects[1]], "koko"), undefined);
  assert.equal(findPromptProject(projects, undefined), undefined);
});

test("one toast carries the project sentence first, with a short repo name", () => {
  assert.equal(
    promptLinkToast("koko", 3),
    "Project koko is not added here. Draft opened without it. Removed 3 invisible characters from the shared prompt.",
  );
  assert.equal(promptLinkToast(undefined, 1), "Removed 1 invisible character from the shared prompt.");
  assert.equal(promptLinkToast("koko", 0), "Project koko is not added here. Draft opened without it.");
  assert.equal(promptLinkToast(undefined, 0), null);
  const long = "a-very-long-repository-name-that-keeps-going-and-going";
  assert.equal(shortRepoName(long).length, 40);
  assert.ok(shortRepoName(long).endsWith("…"));
  assert.equal(shortRepoName("koko"), "koko");
});

test("switching project clears group choices and the quote, and restores worktree", () => {
  const fromFreeChat = projectSwitchPatch(
    { projectId: "free", worktree: false, isFreeChat: true },
    { id: "p1", supportsWorktree: true },
  );
  assert.deepEqual(fromFreeChat, {
    groupProjectId: "",
    members: null,
    baseBranches: {},
    projectId: "p1",
    baseBranch: "",
    worktree: true,
    quotedFrom: null,
  });
  // A checkout choice made in another project stands.
  assert.equal(
    projectSwitchPatch(
      { projectId: "p2", worktree: false, isFreeChat: false },
      { id: "p1", supportsWorktree: true },
    ).worktree,
    false,
  );
  // No worktree where the project cannot offer one.
  assert.equal(
    projectSwitchPatch(
      { projectId: "free", worktree: false, isFreeChat: true },
      { id: "p1", supportsWorktree: false },
    ).worktree,
    false,
  );
  // Same project keeps its group choices; only the quote clears.
  assert.deepEqual(
    projectSwitchPatch(
      { projectId: "p1", worktree: true, isFreeChat: false },
      { id: "p1", supportsWorktree: true },
    ),
    { quotedFrom: null },
  );
});

test("changing provider resets instance and model, staying keeps the instance", () => {
  const known = ["claude-code", "codex"];
  assert.deepEqual(
    providerSwitchPatch("claude-code", { provider: "codex" }, known),
    { provider: "codex", instance: "default", model: "" },
  );
  assert.deepEqual(
    providerSwitchPatch("claude-code", { provider: "codex", model: "gpt-x" }, known),
    { provider: "codex", instance: "default", model: "gpt-x" },
  );
  assert.deepEqual(
    providerSwitchPatch("codex", { provider: "codex", model: "gpt-x" }, known),
    { provider: "codex", model: "gpt-x" },
  );
  assert.deepEqual(providerSwitchPatch("codex", { provider: "codex" }, known), { provider: "codex" });
  assert.equal(providerSwitchPatch("codex", { provider: "unknown" }, known), null);
  assert.equal(providerSwitchPatch("codex", {}, known), null);
});

test("a vendor URL resolves by origin and the toast names the origin", () => {
  const withOrigin = [
    { id: "p1", name: "koko", path: "/Users/efri/dev/koko", repo: { remote: "github.com/efrizalde/koko" } },
  ];
  assert.equal(findPromptProject(withOrigin, "https://github.com/efrizalde/koko/pull/45")?.id, "p1");
  assert.equal(findPromptProject(withOrigin, "https://github.com/someone-else/koko"), undefined);
  assert.equal(
    promptLinkToast("https://user:secret@github.com/efrizalde/koko/pull/45", 0),
    "Project github.com/efrizalde/koko is not added here. Draft opened without it.",
  );
});
