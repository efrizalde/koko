import assert from "node:assert/strict";
import test from "node:test";
import { swipeDragOffsets } from "../src/ui/swipeGesture.ts";

test("Android swipe activation needs clear horizontal travel so vertical scrolling wins", () => {
  const { fromLeft, fromRight } = swipeDragOffsets("android");
  // Symmetric in both directions.
  assert.equal(fromLeft, -fromRight);
  // Roughly twice Android's ~8pt scroll touch slop: sideways drift during a
  // vertical scroll cannot reach the boundary before the list intercepts.
  assert.ok(fromLeft >= 16);
  // Still comfortably short of the 37pt half-action open threshold, so a
  // deliberate swipe (including full-swipe) stays responsive.
  assert.ok(fromLeft < 37);
});

test("other platforms keep the library default activation distance", () => {
  assert.deepEqual(swipeDragOffsets("ios"), { fromLeft: 10, fromRight: -10 });
  assert.deepEqual(swipeDragOffsets("web"), { fromLeft: 10, fromRight: -10 });
});
