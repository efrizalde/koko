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
const { createRemoteApprovalReads } = await import("../src/state/remoteApprovalReads.ts");

test("a stale forced read cannot overwrite the newer list (#434)", () => {
  const reads = createRemoteApprovalReads();
  // A request event forces a re-read under the same waiting-thread key as
  // the read already in flight. The newer read lands first with the new
  // question; the older answer must not drop it again.
  const first = reads.begin("machine-a", "thread-1");
  const forced = reads.begin("machine-a", "thread-1", true);
  assert.notEqual(first, undefined);
  assert.notEqual(forced, undefined);
  assert.equal(reads.commit("machine-a", forced, "thread-1"), true);
  assert.equal(reads.commit("machine-a", first, "thread-1"), false, "the older list never lands last");
  // The same guard keeps a withdrawn question withdrawn.
  const beforeWithdrawal = reads.begin("machine-a", "thread-1", true);
  const afterWithdrawal = reads.begin("machine-a", "", true);
  assert.equal(reads.commit("machine-a", afterWithdrawal, ""), true);
  assert.equal(reads.commit("machine-a", beforeWithdrawal, "thread-1"), false);
});

test("a read that lands after its machine left commits nothing (#434)", () => {
  const reads = createRemoteApprovalReads();
  const gone = reads.begin("machine-a", "thread-1");
  reads.forget("machine-a");
  assert.equal(reads.commit("machine-a", gone, "thread-1"), false, "an away machine's approvals stay off the list");
  const kept = reads.begin("machine-b", "thread-2");
  const dropped = reads.begin("machine-c", "thread-3");
  reads.retain(new Set(["machine-b"]));
  assert.equal(reads.commit("machine-b", kept, "thread-2"), true);
  assert.equal(reads.commit("machine-c", dropped, "thread-3"), false);
  const cleared = reads.begin("machine-b", "thread-4", true);
  reads.clear();
  assert.equal(reads.commit("machine-b", cleared, "thread-4"), false, "a new connection retires the old reads");
});

test("nothing waiting retires a read still in flight (#434)", () => {
  const reads = createRemoteApprovalReads();
  const stale = reads.begin("machine-a", "thread-1");
  assert.equal(reads.noteEmpty("machine-a"), true);
  assert.equal(reads.commit("machine-a", stale, "thread-1"), false, "the empty list stands");
  assert.equal(reads.begin("machine-a", ""), undefined, "the committed empty list needs no re-read");
  // A forced read can land approvals under the empty key while the activity
  // summary lags. The next sync must not clear what it just committed.
  const forced = reads.begin("machine-a", "", true);
  assert.equal(reads.commit("machine-a", forced, ""), true);
  assert.equal(reads.noteEmpty("machine-a"), false, "the landed list stands until the key changes");
});

test("unchanged keys skip, changed keys and failures read again (#434)", () => {
  const reads = createRemoteApprovalReads();
  const first = reads.begin("machine-a", "thread-1");
  assert.equal(reads.begin("machine-a", "thread-1"), undefined, "a read for this key is already in flight");
  assert.equal(reads.commit("machine-a", first, "thread-1"), true);
  assert.equal(reads.begin("machine-a", "thread-1"), undefined, "the committed list covers this key");
  const changed = reads.begin("machine-a", "thread-1,thread-2");
  assert.notEqual(changed, undefined);
  reads.fail("machine-a", changed);
  assert.notEqual(reads.begin("machine-a", "thread-1,thread-2"), undefined, "a failed read is retried on the next sync");
  // A failure of a superseded read does not retire the newer one.
  const older = reads.begin("machine-a", "thread-1", true);
  const newer = reads.begin("machine-a", "thread-1", true);
  reads.fail("machine-a", older);
  assert.equal(reads.commit("machine-a", newer, "thread-1"), true);
  // Machines do not retire each other's reads.
  const a = reads.begin("machine-a", "thread-9", true);
  const b = reads.begin("machine-b", "thread-9", true);
  assert.equal(reads.commit("machine-a", a, "thread-9"), true);
  assert.equal(reads.commit("machine-b", b, "thread-9"), true);
});
