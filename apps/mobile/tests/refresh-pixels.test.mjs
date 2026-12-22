import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { acceptsPull, pullFrame, frames, grid, stages, steps, track } from "../src/ui/refreshPixels.ts";

function cells(d) {
  const pixels = new Set();
  for (const [, start, y, length] of d.matchAll(/M(\d+) (\d+)h(\d+)v1H\d+z/g)) {
    assert.ok(+start + +length <= grid && +y < grid);
    for (let x = +start; x < +start + +length; x++) pixels.add(+y * grid + x);
  }
  return pixels;
}

test("refresh frames stay inside the pixel grid and never go blank", () => {
  assert.equal(frames.length, stages + steps);
  for (const frame of frames) assert.ok(cells(frame).size > 0);
  assert.equal(new Set(frames.slice(stages)).size, steps);
});

test("the arrow closes into a ring, then the highlight loops around a fixed sparkle", () => {
  const ring = cells(track);
  assert.deepEqual(cells(frames[5]), ring);
  const center = (grid * grid - 1) / 2;
  assert.ok(!cells(frames[0]).has(center));
  const lit = new Set();
  const cycle = frames.slice(stages).map(cells);
  cycle.forEach((pixels, index) => {
    assert.ok(pixels.has(center));
    const next = cycle[(index + 1) % steps];
    for (const pixel of pixels) {
      if (ring.has(pixel)) lit.add(pixel);
      else assert.ok(next.has(pixel));
    }
    assert.ok([...pixels].filter((pixel) => !next.has(pixel)).length < 6);
  });
  assert.deepEqual(lit, ring);
});

test("dragging back reverses the morph and a short flick must clear the velocity threshold", () => {
  const distances = [0, 22, 27, 32, 38, 43, 48, 90];
  assert.deepEqual(distances.map(pullFrame), [0, 0, 1, 2, 3, 4, 5, 5]);
  assert.deepEqual(distances.reverse().map(pullFrame), [5, 5, 4, 3, 2, 1, 0, 0]);
  assert.equal(acceptsPull(24, 2000), false);
  assert.equal(acceptsPull(30, 1200), false);
  assert.equal(acceptsPull(30, 1201), true);
  assert.equal(acceptsPull(47, 0), false);
  assert.equal(acceptsPull(48, 0), true);
});

test("all refreshable routes use one pull indicator without a native spinner underneath", () => {
  for (const name of ["index", "library", "notes", "todo", "pull", "pulls", "schedules"]) {
    const source = readFileSync(new URL(`../app/${name}.tsx`, import.meta.url), "utf8");
    assert.equal(source.match(/<PullRefresh\b/g)?.length, name === "index" ? 2 : 1, name);
    assert.doesNotMatch(source, /refreshControl=|<RefreshBadge|<NativeRefresh/, name);
  }
});
