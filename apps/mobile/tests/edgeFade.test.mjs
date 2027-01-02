import assert from "node:assert/strict";
import test from "node:test";
import { edgeFadeStops, edgeFadeState, edgeFadeTreatment } from "../src/ui/edgeFadeModel.ts";

test("no fade when content fits", () => {
  assert.deepEqual(edgeFadeState(0, 200, 180), { top: false, bottom: false });
});

test("bottom only at rest, both mid-scroll, top only at the end", () => {
  assert.deepEqual(edgeFadeState(0, 200, 500), { top: false, bottom: true });
  assert.deepEqual(edgeFadeState(150, 200, 500), { top: true, bottom: true });
  assert.deepEqual(edgeFadeState(300, 200, 500), { top: true, bottom: false });
});

test("solid material swaps the ramp for a defined edge", () => {
  assert.equal(edgeFadeTreatment(false), "ramp");
  assert.equal(edgeFadeTreatment(true), "edge");
});

test("scrolling glass menus skip the overlay and tinted surfaces preserve their alpha", () => {
  assert.equal(edgeFadeStops("transparent"), null);
  assert.deepEqual(edgeFadeStops("#192129B8"), ["#192129B8", "#19212900"]);
  assert.deepEqual(edgeFadeStops("#ffffff"), ["#ffffff", "#ffffff00"]);
  assert.deepEqual(edgeFadeStops("#fff"), ["#ffffff", "#ffffff00"]);
  assert.deepEqual(edgeFadeStops("#fff8"), ["#ffffff88", "#ffffff00"]);
});
