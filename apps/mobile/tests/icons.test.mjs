import assert from "node:assert/strict";
import test from "node:test";
import { androidIcons } from "../src/ui/icons.ts";

test("the raised hand is gone from the mobile icon set", () => {
  assert.equal("hand.raised" in androidIcons, false);
  assert.equal(Object.values(androidIcons).includes("pan_tool"), false);
});

test("the attention language has its bell and padlocks", () => {
  assert.equal(androidIcons.bell, "notifications");
  assert.equal(androidIcons.lock, "lock");
  assert.equal(androidIcons["lock.open"], "lock_open");
});
