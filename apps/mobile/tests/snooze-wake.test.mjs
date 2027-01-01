import assert from "node:assert/strict";
import test from "node:test";
import { planSnoozeWakes } from "../src/state/snoozeWakeModel.ts";

const wake = "2026-12-25T01:00:00Z";
const thread = (id, snooze_woke_at = wake) => ({ id, title: id, snooze_woke_at });
const closed = () => false;

test("a new wake plans one reminder and records the marker", () => {
  const plan = planSnoozeWakes([thread("a"), thread("b", null)], {}, closed);
  assert.deepEqual(plan.wakes.map((w) => [w.thread.id, w.open]), [["a", false]]);
  assert.deepEqual(plan.seen, { a: wake });
});

test("a seen wake never reminds again, a later snooze does", () => {
  assert.equal(planSnoozeWakes([thread("a")], { a: wake }, closed), null);
  const later = "2026-12-25T02:00:00Z";
  const plan = planSnoozeWakes([thread("a", later)], { a: wake }, closed);
  assert.deepEqual(plan.seen, { a: later });
  assert.equal(plan.wakes.length, 1);
});

test("the open thread records its wake quietly", () => {
  const plan = planSnoozeWakes([thread("a"), thread("b")], {}, (id) => id === "a");
  assert.deepEqual(plan.wakes.map((w) => w.open), [true, false]);
  assert.deepEqual(plan.seen, { a: wake, b: wake });
});

test("no wakes, no plan, seen record untouched", () => {
  const seen = { a: wake };
  assert.equal(planSnoozeWakes([], seen, closed), null);
  assert.deepEqual(seen, { a: wake });
});

test("a stale older wake never reminds again or moves the marker back", () => {
  const later = "2026-12-25T02:00:00Z";
  assert.equal(planSnoozeWakes([thread("a")], { a: later }, closed), null);
});

test("a thread listed twice gets one reminder and the newest marker", () => {
  const later = "2026-12-25T02:00:00Z";
  const plan = planSnoozeWakes([thread("a"), thread("a", later)], {}, closed);
  assert.equal(plan.wakes.length, 1);
  assert.deepEqual(plan.seen, { a: later });
  const flipped = planSnoozeWakes([thread("a", later), thread("a")], {}, closed);
  assert.equal(flipped.wakes.length, 1);
  assert.deepEqual(flipped.seen, { a: later });
});

test("an unreadable wake time never reminds or records a marker", () => {
  assert.equal(planSnoozeWakes([thread("a", "not-a-date"), thread("b", "  ")], {}, closed), null);
  const plan = planSnoozeWakes([thread("a", "not-a-date"), thread("b")], {}, closed);
  assert.deepEqual(plan.wakes.map((w) => w.thread.id), ["b"]);
  assert.deepEqual(plan.seen, { b: wake });
});
