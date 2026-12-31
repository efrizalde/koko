import test from "node:test";
import assert from "node:assert/strict";
import { GitStatusMisses, NegativeCache, gitStatusMissKey } from "../src/negativeCache.ts";

// The shared client suite is the one CI runs, so the denied-read window is
// covered here rather than beside the source.
test("a denied Git status read is remembered for the window, then asked again (#479)", async () => {
  const now = { at: 1_000 };
  const misses = new GitStatusMisses(new NegativeCache(60_000, 3, () => now.at));
  const key = gitStatusMissKey("machine-a", "thread-1");
  const denied = { message: "x", data: { problem: { kind: "permission", detail: "x" } } };
  let calls = 0;
  let answer = null;
  const fetch = async () => { calls += 1; if (!answer) throw denied; return answer; };

  await assert.rejects(misses.read("acct", key, fetch), (error) => error === denied);
  // Focus, visibility and timer reads inside the window hand back the same
  // denial without asking again.
  now.at += 30_000;
  await assert.rejects(misses.read("acct", key, fetch), (error) => error === denied);
  assert.equal(calls, 1);
  // Refresh (explicit) always asks, and its success ends the remembered denial.
  answer = { is_git: true };
  assert.deepEqual(await misses.read("acct", key, fetch, true), { is_git: true });
  assert.equal(calls, 2);
  await misses.read("acct", key, fetch);
  assert.equal(calls, 3);
  // A denial remembered again expires on its own window: hits do not renew it.
  answer = null;
  await assert.rejects(misses.read("acct", key, fetch), (error) => error === denied);
  now.at += 59_000;
  await assert.rejects(misses.read("acct", key, fetch), (error) => error === denied);
  now.at += 1_001;
  answer = { is_git: true };
  assert.deepEqual(await misses.read("acct", key, fetch), { is_git: true });
  // Another account never sees the denial.
  answer = null;
  await assert.rejects(misses.read("acct", key, fetch), (error) => error === denied);
  const before = calls;
  await assert.rejects(misses.read("other", key, fetch), (error) => error === denied);
  assert.equal(calls, before + 1);
});
