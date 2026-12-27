import assert from "node:assert/strict";
import { test } from "node:test";
import { freeUpBody, freeUpLabel, freeUpOutcome, groupWorktrees, safeWorktrees, supportsStorageWorktrees, totalLine, worktreeDetail } from "../src/storageWorktrees.ts";

const gb = (bytes) => `${(bytes / 1e9).toFixed(1)} GB`;
const row = (over) => ({
  path: "/w/a", project_id: "p1", project_name: "Alpha", branch: "koko/a", health: "safe", threads: [{ thread_id: "t1", title: "Fix login" }],
  created_at: "2026-12-01T00:00:00Z", ...over,
});

test("groups keep the daemon order and total only measured rows", () => {
  const groups = groupWorktrees([
    row({ estimated_bytes: 2e9 }),
    row({ path: "/w/b", health: "dirty", estimated_bytes: 1e9 }),
    row({ path: "/w/c" }),
    row({ path: "/w/d", project_id: "p2", project_name: "Beta", estimated_bytes: 5e8 }),
  ]);
  assert.deepEqual(groups.map((g) => [g.projectName, g.worktrees.length, g.bytes, g.safeBytes, g.unmeasured]), [
    ["Alpha", 3, 3e9, 2e9, 1],
    ["Beta", 1, 5e8, 5e8, 0],
  ]);
});

test("totals say when sizes are still being measured", () => {
  assert.equal(totalLine([], gb), "No worktrees");
  assert.equal(totalLine([row({})], gb), "1 worktree · measuring");
  assert.equal(totalLine([row({ estimated_bytes: 2e9 }), row({})], gb), "2 worktrees · about 2.0 GB, still measuring");
  assert.equal(totalLine([row({ estimated_bytes: 2e9 })], gb), "1 worktree · about 2.0 GB");
});

test("free-up covers only safe rows and names what goes with them", () => {
  const rows = [row({ estimated_bytes: 1e9 }), row({ path: "/w/b", health: "in_use" })];
  assert.equal(safeWorktrees(rows).length, 1);
  assert.equal(freeUpLabel(1), "Free up 1 worktree");
  assert.equal(freeUpLabel(3), "Free up 3 worktrees");
  const body = freeUpBody(safeWorktrees(rows), "Alpha", gb);
  assert.match(body, /^Removes 1 checkout in Alpha, about 1\.0 GB\./);
  assert.match(body, /Build output inside them/);
  assert.match(body, /Branches and conversations stay/);
});

test("the outcome reports what was kept and why", () => {
  assert.equal(freeUpOutcome({ removed: [{ path: "/a", estimated_bytes: 1e9 }, { path: "/b" }] }, gb), "Freed 2 worktrees, about 1.0 GB.");
  assert.equal(
    freeUpOutcome({ removed: [], kept: [{ path: "/a", health: "dirty", reason: "It has uncommitted changes." }] }, gb),
    "Kept 1 that changed since the list: It has uncommitted changes.",
  );
  assert.equal(freeUpOutcome({ removed: [] }, gb), "Nothing to free.");
});

test("row detail joins status, reasons and conversations", () => {
  assert.equal(worktreeDetail(row({})), "Can be freed. Used by Fix login.");
  assert.equal(
    worktreeDetail(row({ health: "dirty", reasons: ["It has uncommitted changes."], threads: [{ thread_id: "t", title: "Old", archived: true }] })),
    "Uncommitted changes: It has uncommitted changes. Used by Old (archived).",
  );
});

test("the section shows only on daemons that list the feature", () => {
  assert.equal(supportsStorageWorktrees(["storage.worktrees.v1"]), true);
  assert.equal(supportsStorageWorktrees([]), false);
  assert.equal(supportsStorageWorktrees(undefined), false);
});
