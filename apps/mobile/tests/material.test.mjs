import assert from "node:assert/strict";
import test from "node:test";
import { resolveMaterial } from "../src/ui/materialModel.ts";

test("neither setting keeps the blur and tint materials", () => {
  assert.deepEqual(
    resolveMaterial({ reduceTransparency: false, increaseContrast: false }),
    { solid: false, edge: false },
  );
});

test("Reduce Transparency alone forces a solid surface with a defined edge", () => {
  assert.deepEqual(
    resolveMaterial({ reduceTransparency: true, increaseContrast: false }),
    { solid: true, edge: true },
  );
});

test("Increase Contrast alone forces a solid surface with a defined edge", () => {
  assert.deepEqual(
    resolveMaterial({ reduceTransparency: false, increaseContrast: true }),
    { solid: true, edge: true },
  );
});

test("both settings together stay solid with a defined edge", () => {
  assert.deepEqual(
    resolveMaterial({ reduceTransparency: true, increaseContrast: true }),
    { solid: true, edge: true },
  );
});
