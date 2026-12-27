import assert from "node:assert/strict";
import test from "node:test";
import { ARCHIVE_SETTLED_AFTER_CHOICES, OLDER_AFTER_CHOICES, archiveSettledAfter, inOlder, olderAfter, splitOlder } from "../src/older.ts";

const thread = (id, extra = {}) => ({ id, status: "idle", pinned: false, last_seq: 10, updated_at: "2026-10-24T10:00:00Z", ...extra });
const older = (id, extra = {}) => thread(id, { older_at: "2026-11-01T00:00:00Z", ...extra });

test("only threads the daemon settled go to Settled", () => {
  assert.equal(inOlder(thread("a")), false);
  assert.equal(inOlder(older("a")), true);
  assert.equal(inOlder(older("a", { status: "failed" }), { attentionDismissals: { a: 10 } }), true, "a failure waved off");
});

test("a thread that asks for the reader stays in the main list until it is dealt with", () => {
  assert.equal(inOlder(older("a"), { unread: { a: true } }), false, "unread");
  assert.equal(inOlder(older("a", { status: "failed" }), { now: Date.parse("2026-10-24T11:00:00Z") }), false, "a failure not yet seen");
  assert.equal(inOlder(older("a", { status: "failed" }), { now: Date.parse("2026-10-24T15:00:00Z") }), true, "a failure whose attention claim expired");
  assert.equal(inOlder(older("a"), { pending: { a: { child: "question" } } }), false, "a delegated agent waits");
  assert.equal(inOlder(older("a"), { mentions: { a: "2026-10-24T11:00:00Z" } }), false, "an unseen personal mention");
  assert.equal(inOlder(older("a", { status: "running" })), false);
  assert.equal(inOlder(older("a", { status: "awaiting-approval" })), false);
});

test("pinned and opted-out threads never show in Settled, even on a stale row", () => {
  assert.equal(inOlder(older("a", { pinned: true })), false);
  assert.equal(inOlder(older("a", { keep_out_of_older: true })), false);
});

test("splitting keeps each group in the order given", () => {
  const rows = [thread("a"), older("b"), thread("c"), older("d"), older("e")];
  const { recent, older: group } = splitOlder(rows, { unread: { e: true } });
  assert.deepEqual(recent.map((t) => t.id), ["a", "c", "e"]);
  assert.deepEqual(group.map((t) => t.id), ["b", "d"]);
  assert.deepEqual(splitOlder([]), { recent: [], older: [] });
});

test("the auto-settle setting defaults to 7 days and offers short and long choices", () => {
  assert.equal(olderAfter(null), "seven_days");
  assert.equal(olderAfter({}), "seven_days");
  assert.equal(olderAfter({ older_after: "never" }), "never");
  assert.deepEqual(OLDER_AFTER_CHOICES.map((c) => c.label), ["Never", "30 minutes", "2 hours", "1 day", "3 days", "7 days", "30 days"]);
});

test("archiving settled threads is off unless a time is picked", () => {
  assert.equal(archiveSettledAfter(null), "never");
  assert.equal(archiveSettledAfter({}), "never");
  assert.equal(archiveSettledAfter({ archive_settled_after: "thirty_days" }), "thirty_days");
  assert.deepEqual(ARCHIVE_SETTLED_AFTER_CHOICES.map((c) => c.value), ["never", "seven_days", "thirty_days", "ninety_days"]);
});
