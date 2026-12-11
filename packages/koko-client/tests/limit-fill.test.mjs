import assert from "node:assert/strict";
import test from "node:test";
import {
  limitDualLabel,
  limitFillPercent,
  limitPaceTickPercent,
  limitScreenReaderText,
  normalizeLimitFillMode,
} from "../src/limitFill.ts";

test("the fill follows the chosen direction and nothing else moves", () => {
  assert.equal(limitFillPercent(38, "used"), 38);
  assert.equal(limitFillPercent(38, "remaining"), 62);
  assert.equal(limitFillPercent(0, "used"), 0);
  assert.equal(limitFillPercent(0, "remaining"), 100);
  assert.equal(limitFillPercent(100, "used"), 100);
  assert.equal(limitFillPercent(100, "remaining"), 0);
  // Over-reported usage is clamped like the bar, and unknown stays unknown.
  assert.equal(limitFillPercent(140, "used"), 100);
  assert.equal(limitFillPercent(-5, "remaining"), 100);
  assert.equal(limitFillPercent(null, "used"), null);
  assert.equal(limitFillPercent(Number.NaN, "remaining"), null);
});

test("the even-pace tick flips with the fill, naming the same point in the window", () => {
  // 40% through the window: evenLeft 60. A remaining-fill bar marks 60; a
  // used-fill bar marks the 40% of the window already past.
  assert.equal(limitPaceTickPercent(60, "remaining"), 60);
  assert.equal(limitPaceTickPercent(60, "used"), 40);
  assert.equal(limitPaceTickPercent(100, "used"), 0);
  assert.equal(limitPaceTickPercent(0, "remaining"), 0);
});

test("labels and screen-reader text state both readings in either mode", () => {
  assert.equal(limitDualLabel(38), "38% used · 62% left");
  assert.equal(limitDualLabel(0), "0% used · 100% left");
  assert.equal(limitDualLabel(100), "100% used · 0% left");
  // The pair always sums to 100, even for fractional readings.
  assert.equal(limitDualLabel(37.6), "38% used · 62% left");
  assert.equal(limitScreenReaderText(38), "38 percent used, 62 percent left");
  assert.equal(limitScreenReaderText(95), "95 percent used, 5 percent left");
});

test("a saved choice wins; anything else keeps the platform's starting direction", () => {
  assert.equal(normalizeLimitFillMode("used", "remaining"), "used");
  assert.equal(normalizeLimitFillMode("remaining", "used"), "remaining");
  // Desktop starts remaining-fill, mobile used-fill; neither changes for
  // existing readers who never saved a choice.
  assert.equal(normalizeLimitFillMode(null, "remaining"), "remaining");
  assert.equal(normalizeLimitFillMode(undefined, "used"), "used");
  assert.equal(normalizeLimitFillMode("sideways", "remaining"), "remaining");
  assert.equal(normalizeLimitFillMode(42, "used"), "used");
});
