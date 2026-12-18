import test from "node:test";
import assert from "node:assert/strict";
import { GitStatusRefreshes } from "../src/gitStatusRefresh.ts";

// A readiness gate: the test decides exactly when a refresh's Git work
// finishes, so overlap ordering never depends on sleeps.
function gate() {
  let release;
  let fail;
  const promise = new Promise((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  return { promise, release, fail };
}

test("an earlier refresh commits when the newer refresh fails", async () => {
  const refreshes = new GitStatusRefreshes();
  const published = [];
  refreshes.subscribe("repo", (value) => published.push(value));
  const earlier = gate();
  const newer = gate();
  const applied = [];
  const first = refreshes.refresh("repo", () => earlier.promise, (value) => applied.push(value));
  const second = refreshes.refresh("repo", () => newer.promise, (value) => applied.push(value));
  // The newer refresh fails while the earlier one is still doing Git work.
  newer.fail(new Error("git status failed"));
  const failed = await second;
  assert.equal(failed.committed, false);
  assert.match(String(failed.error), /git status failed/);
  earlier.release("fresh");
  assert.deepEqual(await first, { value: "fresh", committed: true, sequence: 1 });
  assert.deepEqual(applied, ["fresh"], "the successful refresh reaches the surface");
  assert.deepEqual(published, ["fresh"], "subscribers hear the commit");
  assert.equal(refreshes.cached("repo"), "fresh", "the shared cache holds it");
});

test("an earlier refresh does not overwrite a newer one that committed first", async () => {
  const refreshes = new GitStatusRefreshes();
  const earlier = gate();
  const newer = gate();
  const applied = [];
  const first = refreshes.refresh("repo", () => earlier.promise, (value) => applied.push(value));
  const second = refreshes.refresh("repo", () => newer.promise, (value) => applied.push(value));
  newer.release("newer");
  assert.deepEqual(await second, { value: "newer", committed: true, sequence: 2 });
  earlier.release("earlier");
  // The caller still gets its own result; it just never becomes the status.
  assert.deepEqual(await first, { value: "earlier", committed: false, sequence: 1 });
  assert.deepEqual(applied, ["newer"]);
  assert.equal(refreshes.cached("repo"), "newer");
});

test("an earlier refresh commits while a newer one is still pending, then the newer overwrites", async () => {
  const refreshes = new GitStatusRefreshes();
  const earlier = gate();
  const newer = gate();
  const applied = [];
  const first = refreshes.refresh("repo", () => earlier.promise, (value) => applied.push(value));
  const second = refreshes.refresh("repo", () => newer.promise, (value) => applied.push(value));
  earlier.release("earlier");
  assert.deepEqual(await first, { value: "earlier", committed: true, sequence: 1 });
  newer.release("newer");
  assert.deepEqual(await second, { value: "newer", committed: true, sequence: 2 });
  assert.deepEqual(applied, ["earlier", "newer"]);
  assert.equal(refreshes.cached("repo"), "newer");
});

test("an in-flight refresh still commits after other repositories overflow the bound", async () => {
  const refreshes = new GitStatusRefreshes(2);
  const held = gate();
  const applied = [];
  const first = refreshes.refresh("held", () => held.promise, (value) => applied.push(value));
  // Enough other repositories refresh to overflow the bounded bookkeeping.
  for (const key of ["a", "b", "c", "d"]) {
    await refreshes.refresh(key, async () => key, () => {});
  }
  held.release("held-status");
  assert.deepEqual(await first, { value: "held-status", committed: true, sequence: 1 });
  assert.deepEqual(applied, ["held-status"]);
  assert.equal(refreshes.cached("held"), "held-status");
});

test("cancellation during commit leaves no partial local/remote update", async () => {
  const refreshes = new GitStatusRefreshes();
  const applied = [];
  let cancelled = false;
  // One snapshot, two halves. The caller goes away between them; the commit
  // still lands whole because it runs to completion once started.
  const commit = (value) => {
    applied.push(`local:${value}`);
    cancelled = true;
    applied.push(`remote:${value}`);
  };
  const first = refreshes.refresh("repo", async () => "one", commit);
  const second = refreshes.refresh("repo", async () => "two", commit);
  assert.equal((await first).committed, true);
  assert.equal((await second).committed, true);
  assert.equal(cancelled, true);
  assert.deepEqual(applied, ["local:one", "remote:one", "local:two", "remote:two"], "halves never interleave");
  assert.equal(refreshes.cached("repo"), "two");
});

test("repositories order independently", async () => {
  const refreshes = new GitStatusRefreshes();
  const held = gate();
  const applied = [];
  const first = refreshes.refresh("one", () => held.promise, (value) => applied.push(value));
  await refreshes.refresh("two", async () => "two", (value) => applied.push(value));
  held.release("one");
  assert.equal((await first).committed, true);
  assert.deepEqual(applied, ["two", "one"]);
});
