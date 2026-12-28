import assert from "node:assert/strict";
import test from "node:test";
import { DelayedListPrefsWrites } from "../src/state/listPrefsWriteModel.ts";

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("a second machine's change does not cancel the first machine's pending write", async () => {
  const written = [];
  const writes = new DelayedListPrefsWrites((id, value) => written.push([id, value]), 5);
  writes.schedule("mac", { unread: { a: true } });
  writes.schedule("pc", { unread: { b: true } });
  await wait(30);
  assert.deepEqual(written, [
    ["mac", { unread: { a: true } }],
    ["pc", { unread: { b: true } }],
  ]);
});

test("the latest value for one machine wins, and cancelling one leaves the other", async () => {
  const written = [];
  const writes = new DelayedListPrefsWrites((id, value) => written.push([id, value]), 5);
  writes.schedule("mac", 1);
  writes.schedule("mac", 2);
  writes.schedule("pc", 3);
  writes.cancel("pc");
  await wait(30);
  assert.deepEqual(written, [["mac", 2]]);

  writes.schedule("mac", 4);
  writes.schedule("pc", 5);
  writes.cancelAll();
  await wait(30);
  assert.deepEqual(written, [["mac", 2]]);
});
