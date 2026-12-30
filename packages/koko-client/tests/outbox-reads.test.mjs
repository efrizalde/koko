import assert from "node:assert/strict";
import test from "node:test";
import { createOutboxReads, OUTBOX_UNREAD_MESSAGE } from "../src/outboxReads.ts";

test("a failed outbox read is not an empty outbox: the next queued send reads again first (#534)", async () => {
  const reads = createOutboxReads();
  const client = {};
  let listing = () => Promise.reject(new Error("database is locked"));
  let restored = 0;
  const run = () => listing().then((items) => { restored += items.length; });

  await assert.rejects(reads.read(client, run));
  assert.equal(reads.unread(client), true);

  // Still failing: nothing may be queued, and the error says so.
  await assert.rejects(reads.beforeQueue(client), { message: OUTBOX_UNREAD_MESSAGE });
  assert.equal(reads.unread(client), true);

  // The store is readable again: the send reads first (restoring what waits), then may queue.
  listing = () => Promise.resolve(["waiting chat"]);
  await reads.beforeQueue(client);
  assert.equal(restored, 1, "the waiting chat is restored before anything new is queued");
  assert.equal(reads.unread(client), false);

  // Once read, queueing does not read again.
  listing = () => Promise.reject(new Error("should not be called"));
  await reads.beforeQueue(client);
});

test("a client whose outbox was read queues without reading again, and clients are tracked apart", async () => {
  const reads = createOutboxReads();
  const good = {};
  const bad = {};
  let calls = 0;
  await reads.read(good, async () => { calls += 1; });
  await assert.rejects(reads.read(bad, () => Promise.reject(new Error("no"))));
  await reads.beforeQueue(good);
  assert.equal(calls, 1);
  assert.equal(reads.unread(good), false);
  assert.equal(reads.unread(bad), true);
});

test("a send queued while the first read is still on its way waits for it, and reads again if it fails", async () => {
  const reads = createOutboxReads();
  const client = {};
  let fail;
  let calls = 0;
  const run = () => {
    calls += 1;
    if (calls === 1) return new Promise((_, reject) => { fail = reject; });
    return Promise.reject(new Error("still locked"));
  };
  reads.read(client, run).catch(() => {});
  let settled = false;
  const waiting = reads.beforeQueue(client).finally(() => { settled = true; });
  waiting.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "nothing is queued while the first read is out");
  fail(new Error("timed out"));
  await assert.rejects(waiting, { message: OUTBOX_UNREAD_MESSAGE });
  assert.equal(calls, 2, "the failed first read is tried once more before refusing");
});

test("a send queued while the first read is still on its way goes once that read succeeds, without another read", async () => {
  const reads = createOutboxReads();
  const client = {};
  let ok;
  let calls = 0;
  void reads.read(client, () => { calls += 1; return new Promise((resolve) => { ok = resolve; }); });
  let queued = false;
  const waiting = reads.beforeQueue(client).then(() => { queued = true; });
  await Promise.resolve();
  assert.equal(queued, false);
  ok();
  await waiting;
  assert.equal(queued, true);
  assert.equal(calls, 1);
});

test("a slow older read landing after a newer one does not overwrite how the latest read went", async () => {
  const reads = createOutboxReads();

  // The newer read fails first; the older one succeeding after it must not
  // clear that failure, or the next send would queue without reading again.
  const client = {};
  let release;
  const older = reads.read(client, () => new Promise((resolve) => { release = resolve; }));
  let calls = 0;
  await assert.rejects(reads.read(client, async () => {
    calls += 1;
    if (calls === 1) throw new Error("database is locked");
  }));
  release();
  await older;
  assert.equal(reads.unread(client), true, "the latest read failed, so the outbox is still unread");
  await reads.beforeQueue(client);
  assert.equal(calls, 2, "the next queued send reads again first");
  assert.equal(reads.unread(client), false);

  // The other way round: an older failure landing after a newer success
  // must not mark a read outbox unread again.
  const healed = {};
  let fail;
  const stale = reads.read(healed, () => new Promise((_, reject) => { fail = reject; }));
  stale.catch(() => {});
  await reads.read(healed, async () => {});
  fail(new Error("timed out"));
  await assert.rejects(stale);
  assert.equal(reads.unread(healed), false);
});
