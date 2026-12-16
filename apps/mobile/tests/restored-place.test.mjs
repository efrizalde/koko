import assert from "node:assert/strict";
import test from "node:test";
import {
  forgetPlace,
  noteRestored,
  placeSortTime,
  reconcilePlaces,
  rememberRestoredPlace,
  forgetRestoredPlace,
  restoredSortTime,
} from "../src/state/restoredPlace.ts";
import { DEFAULT_FILTER, filterThreads, threadShelves } from "../src/state/threadList.ts";

const at = (minutesAgo) => new Date(Date.parse("2026-10-24T12:00:00Z") - minutesAgo * 60000).toISOString();
const placed = (id, extra = {}) => ({ id, status: "idle", updated_at: at(10), ...extra });

test("restore keeps the old sort time once the restamp is seen", () => {
  let overrides = noteRestored({}, "a", at(50));
  // The restore is in flight: the thread still reads archived, place held.
  overrides = reconcilePlaces(overrides, [placed("a", { status: "archived", updated_at: at(1) })]);
  assert.equal(placeSortTime(overrides, placed("a", { updated_at: at(0) })), at(50));
  // Unarchiving restamped it to now; the list still sorts it by its old place.
  const restored = placed("a", { updated_at: at(0) });
  overrides = reconcilePlaces(overrides, [restored]);
  assert.equal(placeSortTime(overrides, restored), at(50));
  // Seeing the same restamped time again changes nothing.
  assert.equal(reconcilePlaces(overrides, [restored]), overrides);
});

test("a later change ends the override and normal sorting resumes", () => {
  let overrides = noteRestored({}, "a", at(50));
  overrides = reconcilePlaces(overrides, [placed("a", { updated_at: at(0) })]);
  // A turn (or a rename) restamps it again: the override is over.
  const changed = placed("a", { updated_at: at(-5) });
  overrides = reconcilePlaces(overrides, [changed]);
  assert.deepEqual(overrides, {});
  assert.equal(placeSortTime(overrides, changed), at(-5));
});

test("a thread archived again is unaffected", () => {
  let overrides = noteRestored({}, "a", at(50));
  overrides = reconcilePlaces(overrides, [placed("a", { updated_at: at(0) })]);
  overrides = reconcilePlaces(overrides, [placed("a", { status: "archived", updated_at: at(0) })]);
  assert.deepEqual(overrides, {});
  // An explicit unarchive afterwards sorts by its real time, at the top.
  assert.equal(placeSortTime(overrides, placed("a", { updated_at: at(-1) })), at(-1));
});

test("an unchanged time is a no-op", () => {
  // The computer kept the place itself: sort time already equals updated time,
  // and the next genuine change ends the override like any other.
  let overrides = noteRestored({}, "a", at(50));
  const restored = placed("a", { updated_at: at(50) });
  overrides = reconcilePlaces(overrides, [restored]);
  assert.equal(placeSortTime(overrides, restored), restored.updated_at);
  overrides = reconcilePlaces(overrides, [placed("a", { updated_at: at(0) })]);
  assert.deepEqual(overrides, {});
});

test("forgetting and missing threads", () => {
  let overrides = noteRestored({}, "a", at(50));
  // A list that does not hold the thread yet keeps its place.
  assert.equal(reconcilePlaces(overrides, [placed("b")]), overrides);
  overrides = forgetPlace(overrides, "a");
  assert.deepEqual(overrides, {});
  assert.equal(forgetPlace(overrides, "a"), overrides);
  assert.deepEqual(noteRestored({}, "a", ""), {});
});

const thread = (id, extra = {}) => ({
  id,
  project_id: "p1",
  title: id,
  provider: { kind: "claude-code", instance: "default" },
  permission_mode: "supervised",
  status: "idle",
  cwd: "/",
  pinned: false,
  created_at: at(100),
  updated_at: at(10),
  last_seq: 1,
  ...extra,
});
const projects = [{ id: "p1", name: "koko", space_id: "s1" }];
const signals = { unread: {}, attentionDismissals: {}, pending: {}, now: Date.parse("2026-10-24T12:00:00Z") };

test("the lists keep a restored thread in its old position until it changes", () => {
  const threads = [thread("newer", { updated_at: at(5) }), thread("restored", { updated_at: at(0) }), thread("older", { updated_at: at(90) })];
  const ids = (list) =>
    filterThreads({ threads: list, projects, spaceId: "s1", filter: DEFAULT_FILTER, isWorking: () => false }).map((t) => t.id);
  rememberRestoredPlace("restored", at(50));
  try {
    assert.equal(restoredSortTime(threads[1]), at(50));
    assert.deepEqual(ids(threads), ["newer", "restored", "older"], "Undo returns it to its old place, not the top");
    const top = filterThreads({ threads, projects, spaceId: "s1", filter: DEFAULT_FILTER, isWorking: () => false });
    assert.deepEqual(threadShelves(top, signals, () => false).recent.map((t) => t.id), ["newer", "restored", "older"]);
    // Sending it a message restamps it again and lifts it normally.
    const changed = threads.map((t) => (t.id === "restored" ? { ...t, updated_at: at(-5) } : t));
    assert.deepEqual(ids(changed), ["restored", "newer", "older"]);
  } finally {
    forgetRestoredPlace("restored");
  }
});
