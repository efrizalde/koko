import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { swipeDragOffsets } from "../src/ui/swipeGesture.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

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

test("revealed swipe actions answer the tap like other buttons", () => {
  const list = read("../src/ui/List.tsx");
  const actions = list.slice(list.indexOf("function SwipeActions"), list.indexOf("export function Swipeable"));
  // No feedback="none": Tap's default scale is the press feedback, and Tap
  // itself stills that scale under Reduce Motion.
  assert.doesNotMatch(actions, /feedback=/);
  assert.match(actions, /label=\{action\.title\}/);
  // The tap path names itself, so handlers can tell it from a full swipe.
  assert.match(actions, /action\.onPress\("tap"\)/);
  const primitives = read("../src/ui/primitives.tsx");
  assert.match(primitives, /mode === "scale" && pressed && !reduced \? 0\.96 : 1/);
});

test("a tapped pin confirms by feel only after it lands, a full swipe does not double", () => {
  const list = read("../src/ui/List.tsx");
  // Full swipe keeps its threshold and commit haptics, then names itself.
  assert.match(list, /scheduleOnRN\(haptics\.threshold\)/);
  assert.match(list, /haptics\.commit\(\);\s+close\(\);\s+action\.onPress\("full"\)/);
  const rows = read("../src/features/ThreadRows.tsx");
  const pin = rows.slice(rows.indexOf('title: thread.pinned ? "Unpin" : "Pin"'), rows.indexOf('title: "Archive"'));
  // Success haptic sits in the resolved branch, tap only; failure still
  // goes to the existing error handler with no success haptic.
  assert.match(pin, /togglePinThread\(thread\)\s+\.then\(\(\) => \{\s+if \(via === "tap"\) haptics\.success\(\);\s+\}\)\s+\.catch\(fail\)/);
});
