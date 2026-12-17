import assert from "node:assert/strict";
import test from "node:test";
import { edgeFadeState } from "../src/ui/edgeFadeModel.ts";

test("no fade when content fits", () => {
  assert.deepEqual(edgeFadeState(0, 200, 180), { top: false, bottom: false });
});

test("bottom only at rest, both mid-scroll, top only at the end", () => {
  assert.deepEqual(edgeFadeState(0, 200, 500), { top: false, bottom: true });
  assert.deepEqual(edgeFadeState(150, 200, 500), { top: true, bottom: true });
  assert.deepEqual(edgeFadeState(300, 200, 500), { top: true, bottom: false });
});
