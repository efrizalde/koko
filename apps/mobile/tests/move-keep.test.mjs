import assert from "node:assert/strict";
import { test } from "node:test";
import {
  beginMoveKeep,
  endMoveKeep,
  moveKeepBusy,
  moveKeepKey,
  subscribeMoveKeep,
} from "../src/features/moveKeepClaim.ts";

test("a double press starts one keep, and the claim holds across unmount until settle", () => {
  const key = moveKeepKey("thread-1", "op-1");
  let notices = 0;
  const unsubscribe = subscribeMoveKeep(() => {
    notices += 1;
  });
  // First press claims synchronously, before any rerender disables the button.
  assert.equal(beginMoveKeep(key), true);
  assert.equal(moveKeepBusy(key), true);
  // Same-tick second press is refused.
  assert.equal(beginMoveKeep(key), false);
  // Switching away and back remounts the banner, which reads busy from the claim.
  assert.equal(moveKeepBusy(key), true);
  assert.equal(beginMoveKeep(key), false);
  // Settle releases it, so a later press can run again.
  endMoveKeep(key);
  assert.equal(moveKeepBusy(key), false);
  assert.equal(beginMoveKeep(key), true);
  endMoveKeep(key);
  unsubscribe();
  assert.equal(notices, 4);
});

test("another operation or thread keeps independently", () => {
  const first = moveKeepKey("thread-1", "op-1");
  const newer = moveKeepKey("thread-1", "op-2");
  const other = moveKeepKey("thread-2", "op-1");
  const unpinned = moveKeepKey("thread-1", undefined);
  assert.equal(beginMoveKeep(first), true);
  assert.equal(beginMoveKeep(newer), true);
  assert.equal(beginMoveKeep(other), true);
  assert.equal(beginMoveKeep(unpinned), true);
  assert.equal(moveKeepBusy(null), false);
  endMoveKeep(first);
  endMoveKeep(newer);
  endMoveKeep(other);
  endMoveKeep(unpinned);
});
