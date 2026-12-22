// A stale list snapshot must not undo a confirmed move or swallow a change:
// only the confirmed position of a row the read still lists replays over it.
import test from "node:test";
import assert from "node:assert/strict";
import { replayProjectPositions, replaySchedulePositions, replayThreadPositions, threadListChanged } from "../src/listReplay.ts";

const thread = (id, extra = {}) => ({
  id, project_id: "p1", title: id, status: "idle", pinned: false, last_seq: 5,
  updated_at: "2026-10-02T00:00:00Z", ...extra,
});

test("a thread moved while a read was in flight stays in its new group", () => {
  const snapshot = [thread("a"), thread("b")];
  const moved = thread("a", { project_id: "p2", pinned: true, last_seq: 6, title: "renamed meanwhile" });
  const next = replayThreadPositions(snapshot, [moved]);
  assert.equal(next[0].project_id, "p2");
  assert.equal(next[0].pinned, true);
  // The read stays the truth for the other fields; the follow-up read lands those.
  assert.equal(next[0].title, "a");
  assert.equal(next[1], snapshot[1]);
});

test("replay never resurrects a row the read does not list, and a newer read wins", () => {
  const snapshot = [thread("a", { last_seq: 9 })];
  assert.equal(replayThreadPositions(snapshot, [thread("gone", { project_id: "p2", last_seq: 99 })]), snapshot);
  assert.equal(replayThreadPositions(snapshot, [thread("a", { project_id: "p2", last_seq: 6 })]), snapshot);
  assert.equal(replayThreadPositions(snapshot, []), snapshot);
});

test("a thread archived while a read was in flight does not come back", () => {
  const snapshot = [thread("a"), thread("b")];
  assert.deepEqual(replayThreadPositions(snapshot, [], ["a"]).map((row) => row.id), ["b"]);
});

test("only a visible change asks for the follow-up read", () => {
  const before = thread("a");
  assert.equal(threadListChanged(before, thread("a", { last_seq: 6, updated_at: "2026-10-02T00:01:00Z" })), false);
  assert.equal(threadListChanged(before, thread("a", { title: "new name" })), true);
  assert.equal(threadListChanged(before, thread("a", { project_id: "p2" })), true);
  assert.equal(threadListChanged(undefined, before), true);
});

test("a project moved to another space while a read was in flight stays there", () => {
  const snapshot = [{ id: "p1", name: "one", space_id: "s1" }, { id: "p2", name: "two", space_id: "s1" }];
  const next = replayProjectPositions(snapshot, [{ id: "p1", name: "renamed", space_id: "s2" }]);
  assert.equal(next[0].space_id, "s2");
  assert.equal(next[0].name, "one");
  assert.equal(next[1], snapshot[1]);
});

test("a schedule moved or deleted while a read was in flight is not put back", () => {
  const schedule = (id, extra = {}) => ({ id, project_id: "p1", home_machine_id: "mac", updated_at: "2026-10-02T00:00:00Z", ...extra });
  const snapshot = [schedule("a"), schedule("b")];
  const next = replaySchedulePositions(snapshot, [schedule("a", { project_id: "p2", updated_at: "2026-10-02T00:01:00Z" })], ["b"]);
  assert.deepEqual(next.map((row) => [row.id, row.project_id]), [["a", "p2"]]);
  // A confirmed schedule the read does not list is left to the follow-up read.
  assert.equal(replaySchedulePositions(snapshot, [schedule("gone")]), snapshot);
});
