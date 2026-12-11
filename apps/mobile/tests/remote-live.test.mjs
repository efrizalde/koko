// Every live machine's thread events on mobile (#242): remote events patch the machine's
// listed rows so Home counts agents on other machines, archive removes the row, stale or
// repeated events change nothing, and subscriptions follow the live set without duplicates.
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
const { applyRemoteListEvent, remoteListAction, subscriptionDiff } = await import("../src/state/remoteLive.ts");

const thread = (id, last_seq, extra = {}) => ({ id, last_seq, status: "active", title: id, ...extra });
const event = (kind, extra = {}) => ({ kind, thread_id: "t1", seq: 1, at: "2026-12-11T00:00:00Z", ...extra });

/** A machine's listed rows with the set's patch rules (`MachineSet.patchThread`/`removeThread`). */
function fakeLists() {
  const rows = new Map();
  return {
    rows,
    patchThread(_machineId, next) {
      const listed = rows.get(next.id);
      if (listed && listed.last_seq > next.last_seq) return false;
      if (next.status === "archived") return this.removeThread(_machineId, next.id);
      rows.set(next.id, next);
      return true;
    },
    removeThread(_machineId, threadId) {
      return rows.delete(threadId);
    },
  };
}

test("a thread created on another machine appears in its listed rows without opening it", () => {
  const lists = fakeLists();
  const result = applyRemoteListEvent(lists, "machine-b", event("thread_created", { thread: thread("t1", 3) }));
  assert.equal(result.changed, true);
  assert.equal(result.refreshActivity, true, "the new row needs its activity summary for the Running count");
  assert.deepEqual([...lists.rows.keys()], ["t1"]);
});

test("thread updates replace the row and archive removes it", () => {
  const lists = fakeLists();
  applyRemoteListEvent(lists, "machine-b", event("thread_created", { thread: thread("t1", 3) }));
  const updated = applyRemoteListEvent(lists, "machine-b", event("thread_updated", { thread: thread("t1", 5, { title: "Renamed" }) }));
  assert.equal(updated.changed, true);
  assert.equal(lists.rows.get("t1").title, "Renamed");
  const archived = applyRemoteListEvent(lists, "machine-b", event("thread_archived"));
  assert.equal(archived.changed, true);
  assert.equal(archived.refreshActivity, false);
  assert.equal(lists.rows.size, 0);
});

test("stale and repeated events change nothing (reconnect replay is safe)", () => {
  const lists = fakeLists();
  applyRemoteListEvent(lists, "machine-b", event("thread_updated", { thread: thread("t1", 5, { title: "Current" }) }));
  const stale = applyRemoteListEvent(lists, "machine-b", event("thread_updated", { thread: thread("t1", 4, { title: "Old" }) }));
  assert.equal(stale.changed, false);
  assert.equal(lists.rows.get("t1").title, "Current");
  const repeatedArchive = applyRemoteListEvent(lists, "machine-b", event("thread_archived", { thread_id: "missing" }));
  assert.equal(repeatedArchive.changed, false);
});

test("activity-bearing events ask for a re-read; transcript deltas do not", () => {
  for (const kind of ["turn_started", "turn_completed", "turn_failed", "runtime_task_started", "runtime_task_completed", "approval_requested", "approval_resolved", "user_input_requested"])
    assert.equal(remoteListAction(event(kind)).refreshActivity, true, kind);
  for (const kind of ["assistant_text_delta", "tool_call_output_delta", "message_queued"])
    assert.deepEqual(remoteListAction(event(kind)), { refreshActivity: false }, kind);
});

test("subscriptions follow the live set: away stops, return resumes, repeats never duplicate", () => {
  // Machine B comes live: subscribe it once.
  assert.deepEqual(subscriptionDiff(["b"], []), { subscribe: ["b"], unsubscribe: [] });
  // Steady state: nothing to do, however often the set changes.
  assert.deepEqual(subscriptionDiff(["b"], ["b"]), { subscribe: [], unsubscribe: [] });
  // B goes away: stop its subscription.
  assert.deepEqual(subscriptionDiff([], ["b"]), { subscribe: [], unsubscribe: ["b"] });
  // B returns and C joins: subscribe both, once each.
  assert.deepEqual(subscriptionDiff(["b", "c"], []), { subscribe: ["b", "c"], unsubscribe: [] });
  // The primary changes: the old primary is followed, the new primary is not.
  assert.deepEqual(subscriptionDiff(["a"], ["b"]), { subscribe: ["a"], unsubscribe: ["b"] });
});
