import assert from "node:assert/strict";
import test from "node:test";
import { androidIcons } from "../src/ui/icons.ts";
import { iconPressTransform } from "../src/ui/iconMotion.ts";

test("the raised hand is gone from the mobile icon set", () => {
  assert.equal("hand.raised" in androidIcons, false);
  assert.equal(Object.values(androidIcons).includes("pan_tool"), false);
});

test("the attention language has its bell and padlocks", () => {
  assert.equal(androidIcons.bell, "notifications");
  assert.equal(androidIcons.lock, "lock");
  assert.equal(androidIcons["lock.open"], "lock_open");
});

test("every icon name maps to a unique Android glyph", () => {
  const seen = new Map();
  for (const [name, glyph] of Object.entries(androidIcons)) {
    assert.equal(seen.has(glyph), false, `${name} and ${seen.get(glyph)} both draw ${glyph} on Android`);
    seen.set(glyph, name);
  }
});

test("state pairs read as two shapes, not one shape in two colours", () => {
  for (const [off, on] of [["pin", "pin.fill"], ["star", "star.fill"], ["checkmark.circle", "checkmark.circle.fill"], ["sparkle", "sparkles"], ["doc", "doc.text"], ["atom", "flask"]]) {
    assert.notEqual(androidIcons[off], androidIcons[on], `${off} / ${on}`);
  }
});

test("glyph press motion follows the family and rests at identity", () => {
  assert.deepEqual(iconPressTransform("arrow.clockwise", true, false), [{ rotate: "120deg" }]);
  assert.deepEqual(iconPressTransform("chevron.left", true, false), [{ translateX: -2 }]);
  assert.deepEqual(iconPressTransform("paperplane", true, false), [{ translateX: 2 }, { translateY: -2 }]);
  // Plain glyphs rely on the Tap target scale alone.
  assert.deepEqual(iconPressTransform("folder", true, false), []);
  // Rest and Reduce Motion zero the same shape, so transitions interpolate.
  assert.deepEqual(iconPressTransform("arrow.clockwise", false, false), [{ rotate: "0deg" }]);
  assert.deepEqual(iconPressTransform("chevron.left", true, true), [{ translateX: 0 }]);
});
