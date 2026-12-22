import assert from "node:assert/strict";
import test from "node:test";
import { MATERIAL_MODES, parseMaterialMode, resolveMaterial, surfaceMaterial } from "../src/ui/materialModel.ts";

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

const standard = { reduceTransparency: false, increaseContrast: false };

test("a clean install or unknown material selects Adaptive Glass", () => {
  for (const raw of [null, "", "other"]) assert.equal(parseMaterialMode(raw), "adaptive");
  for (const mode of MATERIAL_MODES) assert.equal(parseMaterialMode(mode), mode);
});

test("Frosted keeps tint without blur and Solid suppresses both", () => {
  for (const mode of MATERIAL_MODES) {
    const material = surfaceMaterial(standard, mode);
    assert.equal(material.blur, mode === "adaptive" || mode === "native");
    assert.equal(material.solid, mode === "solid");
  }
});

test("accessibility overrides all modes without losing the saved choice", () => {
  for (const mode of MATERIAL_MODES) {
    for (const key of Object.keys(standard)) {
      const material = surfaceMaterial({ ...standard, [key]: true }, mode);
      assert.deepEqual(material, { mode, solid: true, edge: true, blur: false });
    }
  }
});
