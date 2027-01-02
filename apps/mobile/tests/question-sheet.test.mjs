import assert from "node:assert/strict";
import test from "node:test";
import {
  backCollapseDetent,
  bodyPullCollapseDetent,
  collapseQuestionDetent,
  expandQuestionDetent,
  overscrollCollapseDetent,
  QUESTION_BAR_HEIGHT,
  questionSheetHeights,
  resetQuestionDetent,
  scrollCollapseDetent,
  snapQuestionDetent,
  tapQuestionDetent,
} from "../src/state/questionSheetModel.ts";

// A tall card on an 800 pt phone: bar 52, half 400, full 680.
const tall = questionSheetHeights({ viewportHeight: 800, contentHeight: 900 });

test("a new question opens at half height or content height, whichever is smaller", () => {
  assert.deepEqual(tall, { collapsed: QUESTION_BAR_HEIGHT, half: 400, full: 680 });
  const short = questionSheetHeights({ viewportHeight: 800, contentHeight: 260 });
  assert.deepEqual(short, { collapsed: QUESTION_BAR_HEIGHT, half: 260, full: 260 });
  // Unmeasured content still yields a usable half sheet, never a sliver.
  const unmeasured = questionSheetHeights({ viewportHeight: 800, contentHeight: 0 });
  assert.equal(unmeasured.half, QUESTION_BAR_HEIGHT);
  // A tiny viewport cannot invert the detents.
  const tiny = questionSheetHeights({ viewportHeight: 200, contentHeight: 900 });
  assert.ok(tiny.collapsed <= tiny.half && tiny.half <= tiny.full);
});

test("a short pull up from the bar restores half; a long pull lands at full", () => {
  assert.equal(snapQuestionDetent({ from: "collapsed", translationY: -70, velocityY: 0, heights: tall }), "half");
  assert.equal(snapQuestionDetent({ from: "collapsed", translationY: -520, velocityY: 0, heights: tall }), "full");
  // A timid pull that never commits settles back to the bar.
  assert.equal(snapQuestionDetent({ from: "collapsed", translationY: -20, velocityY: 0, heights: tall }), "collapsed");
});

test("dragging down collapses from half, and a long drag from full reaches the bar", () => {
  assert.equal(snapQuestionDetent({ from: "half", translationY: 90, velocityY: 0, heights: tall }), "collapsed");
  assert.equal(snapQuestionDetent({ from: "full", translationY: 560, velocityY: 0, heights: tall }), "collapsed");
  assert.equal(snapQuestionDetent({ from: "full", translationY: 200, velocityY: 0, heights: tall }), "half");
  assert.equal(snapQuestionDetent({ from: "half", translationY: -260, velocityY: 0, heights: tall }), "full");
});

test("a flick commits one detent even when the drag was short", () => {
  assert.equal(snapQuestionDetent({ from: "half", translationY: 12, velocityY: 1400, heights: tall }), "collapsed");
  assert.equal(snapQuestionDetent({ from: "collapsed", translationY: -12, velocityY: -1400, heights: tall }), "half");
  // A gentle release near the start stays put.
  assert.equal(snapQuestionDetent({ from: "half", translationY: 10, velocityY: 60, heights: tall }), "half");
});

test("tapping the header cycles bar, half, and full", () => {
  assert.equal(tapQuestionDetent("collapsed", tall), "half");
  assert.equal(tapQuestionDetent("half", tall), "full");
  assert.equal(tapQuestionDetent("full", tall), "half");
  // Content that fits at half has no full: the tap collapses instead.
  const short = questionSheetHeights({ viewportHeight: 800, contentHeight: 260 });
  assert.equal(tapQuestionDetent("half", short), "collapsed");
});

test("a new question resets to half; one settling does not move the sheet", () => {
  assert.equal(resetQuestionDetent([], ["q1"]), "half");
  assert.equal(resetQuestionDetent(["q1"], ["q1", "q2"]), "half");
  assert.equal(resetQuestionDetent(["q1", "q2"], ["q2"]), null);
  assert.equal(resetQuestionDetent(["q1"], ["q1"]), null);
});

test("Android Back collapses an open sheet and falls through once collapsed", () => {
  assert.equal(backCollapseDetent("half"), "collapsed");
  assert.equal(backCollapseDetent("full"), "collapsed");
  // Null lets Back leave the thread instead of trapping the reader here.
  assert.equal(backCollapseDetent("collapsed"), null);
});

test("scrolling the transcript collapses the sheet once", () => {
  assert.equal(scrollCollapseDetent("half"), "collapsed");
  assert.equal(scrollCollapseDetent("full"), "collapsed");
  assert.equal(scrollCollapseDetent("collapsed"), null);
});

test("pulling the body down past its top collapses; a small bounce does not", () => {
  assert.equal(overscrollCollapseDetent("half", -70), "collapsed");
  assert.equal(overscrollCollapseDetent("full", -56), "collapsed");
  assert.equal(overscrollCollapseDetent("half", -20), null);
  assert.equal(overscrollCollapseDetent("half", 120), null);
  assert.equal(overscrollCollapseDetent("collapsed", -70), null);
});

test("an Android body pull at the top collapses past the commit distance only", () => {
  assert.equal(bodyPullCollapseDetent("half", 56), "collapsed");
  assert.equal(bodyPullCollapseDetent("full", 120), "collapsed");
  // Travel spent scrolling back to the top is not counted, so a short pull
  // once there settles back into the card.
  assert.equal(bodyPullCollapseDetent("half", 20), null);
  assert.equal(bodyPullCollapseDetent("half", 0), null);
  assert.equal(bodyPullCollapseDetent("collapsed", 120), null);
});

test("a short card has no dead full detent to land in", () => {
  const short = questionSheetHeights({ viewportHeight: 800, contentHeight: 260 });
  // A long pull from the bar and a flick up at half land at half, the
  // tallest the content gets, instead of a full the same height.
  assert.equal(snapQuestionDetent({ from: "collapsed", translationY: -520, velocityY: 0, heights: short }), "half");
  assert.equal(snapQuestionDetent({ from: "half", translationY: -12, velocityY: -1400, heights: short }), "half");
  // One committed pull down from the merged height reaches the bar, and a
  // tap from a full left behind by shrinking content does the same.
  assert.equal(snapQuestionDetent({ from: "full", translationY: 90, velocityY: 0, heights: short }), "collapsed");
  assert.equal(tapQuestionDetent("full", short), "collapsed");
  // The accessibility steps skip the dead pair the same way.
  assert.equal(expandQuestionDetent("collapsed", short), "half");
  assert.equal(expandQuestionDetent("half", short), "half");
  assert.equal(collapseQuestionDetent("full", short), "collapsed");
  assert.equal(collapseQuestionDetent("half", short), "collapsed");
  assert.equal(expandQuestionDetent("half", tall), "full");
  assert.equal(collapseQuestionDetent("full", tall), "half");
});
