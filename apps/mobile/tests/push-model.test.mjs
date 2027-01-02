import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import {
  edgeSwipeCommits,
  firstScreenRowCount,
  initialPageSettled,
  nextPageSettled,
  pageSettleEventForTransition,
  pushAnimation,
  pushDurationMs,
  pushFrame,
  visibleRowCount,
} from "../src/ui/pushModel.ts";

test("push frame slides in over a drifting, dimming covered page", () => {
  assert.deepEqual(pushFrame(0, 400), {
    incomingX: 400,
    coveredX: 0,
    veilOpacity: 0,
    incomingOpacity: 1,
  });
  const mid = pushFrame(0.5, 400);
  assert.equal(mid.incomingX, 200);
  assert.equal(mid.coveredX, -60);
  assert.ok(Math.abs(mid.veilOpacity - 0.075) < 1e-9);
  assert.deepEqual(pushFrame(1, 400), {
    incomingX: 0,
    coveredX: -120,
    veilOpacity: 0.15,
    incomingOpacity: 1,
  });
  // Progress clamps, so a leaving page returns the covered page to rest.
  assert.equal(pushFrame(-1, 400).coveredX, 0);
  assert.equal(pushFrame(2, 400).incomingX, 0);
});

test("reduced motion and fade arrivals cross-fade, instant is settled", () => {
  assert.deepEqual(pushFrame(0.25, 400, "push", true), {
    incomingX: 0,
    coveredX: 0,
    veilOpacity: 0,
    incomingOpacity: 0.25,
  });
  assert.equal(pushFrame(0.25, 400, "fade").incomingOpacity, 0.25);
  assert.deepEqual(pushFrame(0, 400, "instant"), {
    incomingX: 0,
    coveredX: 0,
    veilOpacity: 0,
    incomingOpacity: 1,
  });
});

test("stack animation slides on Android, stays native on iOS, fades reduced", () => {
  assert.equal(pushAnimation("android", false), "ios_from_right");
  assert.equal(pushAnimation("ios", false), "default");
  assert.equal(pushAnimation("android", true), "fade");
  assert.equal(pushAnimation("ios", true), "fade");
});

test("edge swipe release velocity decides", () => {
  assert.equal(edgeSwipeCommits(40, 900, 400), true);
  assert.equal(edgeSwipeCommits(260, -900, 400), false);
  assert.equal(edgeSwipeCommits(260, 0, 400), true);
  assert.equal(edgeSwipeCommits(120, 0, 400), false);
  assert.equal(edgeSwipeCommits(4, 900, 400), false);
});

test("first screen row count covers the fold plus one", () => {
  assert.equal(firstScreenRowCount(800, 64, 180), 11);
  assert.equal(firstScreenRowCount(640, 64), 11);
  assert.equal(firstScreenRowCount(0, 64), 1);
  assert.equal(firstScreenRowCount(800, 0), 1);
  // An unreadable height must not blank the first screen with a NaN count.
  assert.equal(firstScreenRowCount(Number.NaN, 64, 180), 1);
  assert.equal(firstScreenRowCount(Number.POSITIVE_INFINITY, 64, 180), 1);
  assert.equal(firstScreenRowCount(800, Number.NaN, 180), 1);
  assert.equal(firstScreenRowCount(800, 64, Number.NaN), 14);
});

test("settling is one-way, even during a back swipe", () => {
  assert.equal(initialPageSettled("instant"), true);
  assert.equal(initialPageSettled("push"), false);
  assert.equal(initialPageSettled("fade"), false);
  assert.equal(nextPageSettled(false, "back-swipe"), false);
  assert.equal(nextPageSettled(false, "landed"), true);
  assert.equal(nextPageSettled(false, "fade-complete"), true);
  assert.equal(nextPageSettled(false, "system-back"), true);
  assert.equal(nextPageSettled(false, "replace"), true);
  for (const event of ["landed", "fade-complete", "back-swipe", "system-back", "replace"]) {
    assert.equal(nextPageSettled(true, event), true);
  }
});

test("rows past the first screen wait until the page settles", () => {
  assert.equal(visibleRowCount(50, 11, false), 11);
  assert.equal(visibleRowCount(50, 11, true), 50);
  assert.equal(visibleRowCount(5, 11, false), 5);
  assert.equal(visibleRowCount(0, 11, false), 0);
});

test("Android predictive back is on, so the edge swipe drags under the finger", () => {
  const app = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8")).expo;
  assert.equal(app.android.predictiveBackGestureEnabled, true);
});

test("pushed pages defer below-fold work until the slide lands", () => {
  const thread = readFileSync(new URL("../app/thread/[id].tsx", import.meta.url), "utf8");
  // First screenful only while sliding, full draw distance once settled.
  assert.match(thread, /drawDistance=\{pageSettled \? 400 : 0\}/);
  // Older transcript pages wait for the settle too.
  assert.match(thread, /pageSettled && focused && userScrolled\.current/);
  // A just-created thread arrives instantly, so it starts settled.
  assert.match(thread, /created === "1" \? "instant" : "push"/);
  const library = readFileSync(new URL("../app/library.tsx", import.meta.url), "utf8");
  assert.match(library, /const settled = usePageSettled\(\)/);
});

test("settle follows the real transition end, reduced fade is short", () => {
  assert.equal(pageSettleEventForTransition(false), "landed");
  assert.equal(pageSettleEventForTransition(true), "system-back");
  assert.equal(nextPageSettled(false, pageSettleEventForTransition(false)), true);
  assert.equal(nextPageSettled(false, pageSettleEventForTransition(true)), true);
  assert.equal(pushDurationMs(false), 320);
  assert.equal(pushDurationMs(true), 150);
  const hook = readFileSync(new URL("../src/ui/usePageSettled.ts", import.meta.url), "utf8");
  assert.match(hook, /addListener\("transitionEnd"/);
  assert.match(hook, /pushDurationMs\(reduced\)/);
  const layout = readFileSync(new URL("../app/_layout.tsx", import.meta.url), "utf8");
  assert.match(layout, /animationDuration: pushDurationMs\(reduced\)/);
});
