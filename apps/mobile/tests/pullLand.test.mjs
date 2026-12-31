import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });

const { landAction, mergeConfirm } = await import("../src/state/pullLandModel.ts");

const pull = (over = {}) => ({
  number: 438, title: "Merge from the phone", url: "https://github.com/o/r/pull/438", state: "OPEN",
  head: "feature", base: "main", is_draft: false, author: "ef", updated_at: "2026-12-27T00:00:00Z", mergeable: "MERGEABLE", ...over,
});
const viewer = (over = {}) => ({
  can_merge: true, can_merge_as_admin: false, can_update_branch: true, can_enable_auto_merge: true, can_disable_auto_merge: true,
  can_mark_ready: true, merge_methods: ["squash", "merge", "rebase"], ...over,
});
const detail = ({ pr, ...rest } = {}) => ({
  pull_request: pull(pr), head_sha: "0123456789abcdef", merge_state_status: "CLEAN", checks: [{ name: "lint", status: "COMPLETED", conclusion: "SUCCESS", url: "" }],
  viewer: viewer(), reviews: [], ...rest,
});

test("#438: a pull request that can merge now offers the repository's first method, with the rest beside it", () => {
  const land = landAction(detail());
  assert.equal(land.kind, "merge");
  assert.deepEqual([land.method, land.label], ["squash", "Squash and merge"]);
  assert.deepEqual(land.others.map((o) => o.method), ["merge", "rebase"]);
  const rebaseOnly = landAction(detail({ viewer: viewer({ merge_methods: ["rebase"] }) }));
  assert.deepEqual([rebaseOnly.method, rebaseOnly.others], ["rebase", []], "only what the repository allows");
});

test("#438: a draft offers Ready for review, and nothing when the account may not", () => {
  const draft = { pr: { is_draft: true }, merge_state_status: "DRAFT" };
  assert.deepEqual(landAction(detail(draft)), { kind: "ready", label: "Ready for review" });
  assert.equal(landAction(detail({ ...draft, viewer: viewer({ can_mark_ready: false }) })), null);
});

test("#438: no viewer evidence, no offer: a missing viewer is not permission", () => {
  // The assessment defaults a missing viewer to can-merge and squash. The
  // phone must not turn that default into a Merge or Ready button.
  assert.equal(landAction(detail({ viewer: undefined })), null, "mergeable, viewer absent");
  const draft = { pr: { is_draft: true }, merge_state_status: "DRAFT" };
  assert.equal(landAction(detail({ ...draft, viewer: undefined })), null, "draft, viewer absent");
  // Permission without an allowed method is not a merge offer either.
  assert.equal(landAction(detail({ viewer: viewer({ merge_methods: [] }) })), null, "empty merge_methods");
});

test("#438: no action while something blocks the merge, the account cannot merge, or it is finished", () => {
  const cases = {
    "failing check": detail({ checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE", url: "", is_required: true }], merge_state_status: "BLOCKED" }),
    "running check": detail({ checks: [{ name: "lint", status: "IN_PROGRESS", conclusion: "", url: "", is_required: true }], merge_state_status: "BLOCKED" }),
    conflicts: detail({ merge_state_status: "DIRTY", pr: { mergeable: "CONFLICTING" } }),
    "no write access": detail({ viewer: viewer({ can_merge: false }) }),
    "still computing": detail({ merge_state_status: "UNKNOWN", pr: { mergeable: "UNKNOWN" } }),
    merged: detail({ pr: { state: "MERGED" } }),
    "merge queue": detail({ merge_queue_required: true }),
  };
  for (const [why, input] of Object.entries(cases)) assert.equal(landAction(input)?.kind === "merge" ? why : null, null, why);
  // "Merge anyway" is a desktop decision: an admin bypass never shows up on the phone.
  const admin = landAction(detail({ merge_state_status: "BLOCKED", viewer: viewer({ can_merge_as_admin: true }), reviews: [] }));
  assert.notEqual(admin?.kind, "merge");
  // Mergeable now with a failing optional check: the assessment's destructive
  // "Merge anyway" menu entry must not become a phone merge either.
  const unstable = landAction(detail({
    merge_state_status: "UNSTABLE",
    checks: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE", url: "" }],
    viewer: viewer({ can_merge_as_admin: true }),
  }));
  assert.notEqual(unstable?.kind, "merge");
  // No reviewed head, no merge offer: the confirm could not name the SHA the
  // daemon enforces, so the page must not offer to merge at all.
  for (const head_sha of ["", "   ", undefined]) assert.equal(landAction(detail({ head_sha })), null, `head_sha ${head_sha}`);
});

test("#438: the confirm names the change, its reviewed head, the base and the method", () => {
  const words = mergeConfirm(438, "0123456789abcdef", "main", "squash");
  assert.equal(words.title, "Merge #438 into main?");
  assert.match(words.message, /\(0123456\)/);
  assert.match(words.message, /nothing merges/);
  assert.equal(words.confirm, "Squash and merge");
  assert.match(mergeConfirm(1, "abc", "dev", "merge").message, /^Adds a merge commit to dev,/);
  assert.match(mergeConfirm(1, "abc", "dev", "rebase").message, /^Rebases its commits onto dev,/);
  for (const m of ["squash", "merge", "rebase"]) assert.doesNotMatch(Object.values(mergeConfirm(1, "abc", "dev", m)).join(" "), /—|--/);
});
