import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceSendHold,
  createSendHold,
  maintainAtEnd,
  shouldInstantRepin,
  workingSlotShown,
  SEND_HOLD_CAP_MS,
} from "../src/state/sendHoldModel.ts";

const hold = (patch = {}) =>
  createSendHold({
    key: "outgoing:1",
    now: 1000,
    platform: "ios",
    keyboardUp: false,
    ...patch,
  });

test("a sized outgoing row releases the hold with one settle scroll", () => {
  const step = advanceSendHold(hold(), { type: "sized", key: "outgoing:1" });
  assert.equal(step.hold, null);
  assert.equal(step.settleScroll, true);
});

test("another row measuring does not release the hold", () => {
  const step = advanceSendHold(hold(), { type: "sized", key: "turn:reply" });
  assert.equal(step.hold?.sized, false);
  assert.equal(step.settleScroll, false);
});

test("android with the keyboard up waits for it to finish closing", () => {
  const start = hold({ platform: "android", keyboardUp: true });
  assert.equal(start.keyboardPending, true);
  const sized = advanceSendHold(start, { type: "sized", key: "outgoing:1" });
  assert.equal(sized.hold?.sized, true);
  assert.equal(sized.settleScroll, false);
  const hidden = advanceSendHold(sized.hold, { type: "keyboard-hidden" });
  assert.equal(hidden.hold, null);
  assert.equal(hidden.settleScroll, true);
});

test("android with the keyboard down, and ios either way, settle on size alone", () => {
  assert.equal(hold({ platform: "android" }).keyboardPending, false);
  assert.equal(hold({ platform: "ios", keyboardUp: true }).keyboardPending, false);
  const step = advanceSendHold(hold({ platform: "android" }), {
    type: "keyboard-hidden",
  });
  assert.equal(step.hold?.keyboardPending, false);
  assert.equal(step.settleScroll, false);
});

test("a hold that never releases gives the list back at the cap", () => {
  const start = hold({ platform: "android", keyboardUp: true });
  const early = advanceSendHold(start, {
    type: "tick",
    now: 1000 + SEND_HOLD_CAP_MS - 1,
  });
  assert.notEqual(early.hold, null);
  assert.equal(early.settleScroll, false);
  const capped = advanceSendHold(start, {
    type: "tick",
    now: 1000 + SEND_HOLD_CAP_MS,
  });
  assert.equal(capped.hold, null);
  assert.equal(capped.settleScroll, true);
});

test("a cancelled send releases without a settle scroll", () => {
  const step = advanceSendHold(hold(), { type: "cancelled" });
  assert.equal(step.hold, null);
  assert.equal(step.settleScroll, false);
  assert.deepEqual(advanceSendHold(null, { type: "cancelled" }), {
    hold: null,
    settleScroll: false,
  });
});

test("instant re-pin on new rows or turn end is ios-only", () => {
  assert.equal(shouldInstantRepin("ios"), true);
  assert.equal(shouldInstantRepin("android"), false);
});

test("maintain-at-end stays off while a send settles", () => {
  assert.equal(maintainAtEnd(true, hold()), false);
  assert.equal(maintainAtEnd(true, null), true);
  assert.equal(maintainAtEnd(false, null), false);
});

test("the working slot joins with the bubble or a running turn and stays", () => {
  assert.equal(
    workingSlotShown({ joined: false, outgoing: false, running: false }),
    false,
  );
  assert.equal(
    workingSlotShown({ joined: false, outgoing: true, running: false }),
    true,
  );
  assert.equal(
    workingSlotShown({ joined: false, outgoing: false, running: true }),
    true,
  );
  // Once joined it stays while the thread is open, turn over or not.
  assert.equal(
    workingSlotShown({ joined: true, outgoing: false, running: false }),
    true,
  );
});
