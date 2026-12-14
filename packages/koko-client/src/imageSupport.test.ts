import { expect, test } from "bun:test";
import { imageSupportRows, withImageSupport } from "./imageSupport.ts";
import type { ProviderStatus } from "./types.ts";

const provider = (models: ProviderStatus["models"]): ProviderStatus => ({
  kind: "opencode",
  display_name: "OpenCode",
  available: true,
  supported_permission_modes: [],
  supports_fork: false,
  supports_model_switch: true,
  models,
  instances: ["default"],
});

test("only text-only or declared models need a settings row", () => {
  const rows = imageSupportRows(
    [provider([
      { id: "p/texty", display_name: "Texty", image_input: false },
      { id: "p/vision", display_name: "Vision", image_input: true },
      { id: "p/mystery", display_name: "Mystery" },
      { id: "p/declared", display_name: "Declared", image_input: true },
    ])],
    { opencode: { env: {}, model_image_input: { "p/declared": false } } },
  );
  expect(rows.map((r) => [r.modelId, r.effective])).toEqual([["p/texty", false], ["p/declared", false]]);
});

test("declaring what the harness reports clears the override", () => {
  expect(withImageSupport({ "p/texty": true }, "p/texty", false, false)).toEqual({});
  expect(withImageSupport(undefined, "p/texty", false, true)).toEqual({ "p/texty": true });
  expect(withImageSupport({ "p/other": true }, "p/texty", false, true)).toEqual({ "p/other": true, "p/texty": true });
});
