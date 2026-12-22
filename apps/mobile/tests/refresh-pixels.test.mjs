import test from "node:test";
import assert from "node:assert/strict";
import { frames, grid, stages, steps, track } from "../src/ui/refreshPixels.ts";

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
