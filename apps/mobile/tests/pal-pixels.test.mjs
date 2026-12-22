import test from "node:test";
import assert from "node:assert/strict";
import { inks, lastFrame, pixelFrame } from "../src/ui/palPixels.ts";

test("the TV keeps its original sprout, face and offline eyes", () => {
  const tv = pixelFrame(lastFrame, false, 0);
  const offline = pixelFrame(lastFrame, true, 0);
  for (const i of [3, 4, 5, 6]) assert.equal(tv[i], offline[i]);
  assert.notEqual(tv[2], offline[2]);
  assert.ok(tv[2].includes("M102 24h42v6H102z"));
  assert.ok(offline[2].includes("M72 90h24v6H72z"));
});

test("green pixels travel as individual glyphs with stable endpoints", () => {
  for (const offline of [true, false]) {
    for (const seed of [0, 7, 255]) {
      for (let i = 0; i <= lastFrame; i++) {
        const paths = pixelFrame(i, offline, seed);
        assert.equal(paths.length, inks.length);
        assert.ok(paths.every(path => !/NaN|undefined/.test(path)));
        if (!i || i === lastFrame) assert.deepEqual(paths, pixelFrame(i, offline, 0));
        else assert.ok(paths.join("").split("M").length > 150);
        if (i === lastFrame / 2) {
          assert.match(paths[0], /h2v2h2/);
          assert.match(paths[0], /l-4 6/);
          assert.ok(paths.slice(1).every(path => path === "M0 0"));
        }
      }
    }
  }
});
