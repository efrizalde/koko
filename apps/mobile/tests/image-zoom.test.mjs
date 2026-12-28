import assert from "node:assert/strict";
import test from "node:test";
import {
  clampPanOffset,
  containedImageSize,
  doubleTapZoom,
  panLimits,
} from "../src/state/imageZoom.ts";

// A portrait phone view.
const view = { width: 400, height: 800 };

test("a wide image letterboxes top and bottom, a narrow one at the sides", () => {
  assert.deepEqual(containedImageSize({ width: 1600, height: 900 }, view), {
    width: 400,
    height: 225,
  });
  assert.deepEqual(containedImageSize({ width: 600, height: 1600 }, view), {
    width: 300,
    height: 800,
  });
  // Unknown natural size keeps the old whole-view behavior.
  assert.deepEqual(containedImageSize(null, view), view);
});

test("pan limits follow the contained rect, and a smaller axis stays centered", () => {
  const wide = containedImageSize({ width: 1600, height: 900 }, view);
  // At 2.5x the wide image is 1000x562.5: it covers the width, so x can
  // pan to its edges, but it is still shorter than the view, so y is pinned.
  assert.deepEqual(panLimits(wide, view, 2.5), { x: 300, y: 0 });
  assert.deepEqual(clampPanOffset({ x: 999, y: 999 }, wide, view, 2.5), { x: 300, y: 0 });
  assert.deepEqual(clampPanOffset({ x: -999, y: -999 }, wide, view, 2.5), { x: -300, y: 0 });

  const narrow = containedImageSize({ width: 600, height: 1600 }, view);
  // At 2.5x the narrow image is 750x2000 and covers both axes.
  assert.deepEqual(panLimits(narrow, view, 2.5), { x: 175, y: 600 });
  assert.deepEqual(clampPanOffset({ x: 999, y: -999 }, narrow, view, 2.5), { x: 175, y: -600 });
});

test("double-tapping near a corner zooms with that detail under the finger", () => {
  const contained = containedImageSize({ width: 1600, height: 900 }, view);
  const tap = { x: 380, y: 400 };
  const zoomed = doubleTapZoom({
    tap,
    view,
    contained,
    scale: 1,
    offset: { x: 0, y: 0 },
    targetScale: 2.5,
  });
  assert.equal(zoomed.scale, 2.5);
  // The tapped content point, scaled about the view center and offset,
  // lands back on the tap point.
  const contentX = tap.x - view.width / 2;
  assert.equal(view.width / 2 + zoomed.x + contentX * zoomed.scale, tap.x);
  // The short axis stays centered instead of chasing the tap into the margin.
  assert.equal(zoomed.y, 0);
});

test("double-tap zoom clamps at the image edge instead of showing blank margin", () => {
  const contained = containedImageSize({ width: 600, height: 1600 }, view);
  const zoomed = doubleTapZoom({
    tap: { x: 400, y: 800 },
    view,
    contained,
    scale: 1,
    offset: { x: 0, y: 0 },
    targetScale: 2.5,
  });
  assert.deepEqual(zoomed, { scale: 2.5, x: -175, y: -600 });
});

test("a nonsensical size or scale never pins or poisons the zoom", () => {
  // An infinite natural width used to fit to a zero rect, so a zoomed
  // image could not pan at all. Unknown size falls back to the whole view.
  assert.deepEqual(containedImageSize({ width: Infinity, height: 900 }, view), view);
  assert.deepEqual(containedImageSize({ width: 1600, height: NaN }, view), view);
  assert.deepEqual(panLimits({ width: Infinity, height: 225 }, view, 2.5), { x: 0, y: 0 });
  assert.deepEqual(panLimits(view, view, NaN), { x: 0, y: 0 });
  assert.deepEqual(clampPanOffset({ x: 999, y: 999 }, view, view, Infinity), { x: 0, y: 0 });
  const zoomed = doubleTapZoom({
    tap: { x: 380, y: 400 },
    view,
    contained: view,
    scale: 0,
    offset: { x: 0, y: 0 },
    targetScale: 2.5,
  });
  assert.equal(zoomed.scale, 2.5);
  assert.ok(Number.isFinite(zoomed.x) && Number.isFinite(zoomed.y));
  assert.deepEqual(
    doubleTapZoom({
      tap: { x: 380, y: 400 },
      view,
      contained: view,
      scale: 1,
      offset: { x: 0, y: 0 },
      targetScale: Infinity,
    }),
    { scale: 1, x: 0, y: 0 },
  );
});

test("double-tapping a zoomed image returns to fit, centered", () => {
  const contained = containedImageSize({ width: 1600, height: 900 }, view);
  assert.deepEqual(
    doubleTapZoom({
      tap: { x: 40, y: 700 },
      view,
      contained,
      scale: 2.5,
      offset: { x: -200, y: 0 },
      targetScale: 1,
    }),
    { scale: 1, x: 0, y: 0 },
  );
});
