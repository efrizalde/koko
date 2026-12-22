import test from "node:test";
import assert from "node:assert/strict";
import { inks, lastFrame, pixelFrame, pixelPaths } from "../src/ui/palPixels.ts";

test("the TV keeps its original sprout, face and offline eyes", () => {
  const tv = pixelFrame(lastFrame, false, 0);
  const offline = pixelFrame(lastFrame, true, 0);
  assert.equal(tv[4], ".................lllllll........a...");
  assert.equal(tv[13], ".......illiiilliiiiiilliiilli.......");
  assert.equal(offline[15], ".......illiilllliiiilllliilli.......");
  assert.equal(offline[18], ".......illiiiiiiilliiiiiiilli.......");
  assert.deepEqual(offline.map((row, i) => row === tv[i] ? -1 : i).filter(i => i >= 0),
    [13, 14, 15, 16, 17, 18]);
});

test("all glyph frames stay on the grid and have stable endpoints", () => {
  for (const offline of [true, false]) {
    for (const seed of [0, 7, 255]) {
      for (let i = 0; i <= lastFrame; i++) {
        const rows = pixelFrame(i, offline, seed);
        assert.equal(rows.length, 30);
        assert.ok(rows.every(row => /^[.kilgpas]{36}$/.test(row)));
        assert.equal(pixelPaths(rows).length, inks.length);
        assert.ok(rows.join("").replaceAll(".", "").length > 80);
        if (!i || i === lastFrame) assert.deepEqual(rows, pixelFrame(i, offline, 0));
      }
    }
  }
});
