import { describe, expect, test } from "bun:test";
import { NO_REFUSALS, isRefusedMode, isRefusedModel, modeOffered, modelOffered, offerableEfforts, refusedEffortsFor } from "./pickerRefusals";
import type { PickerRefusals } from "./types";

const refusals: PickerRefusals = {
  models: ["p/refused"],
  efforts: [
    { model: "p/m", effort: "xhigh" },
    { model: "p/plain" },
    { effort: "max" },
  ],
  modes: ["auto"],
};

describe("picker refusals", () => {
  test("a refused model hides unless it is current", () => {
    expect(isRefusedModel(refusals, "p/refused")).toBe(true);
    expect(modelOffered(refusals, "p/refused", "p/other")).toBe(false);
    expect(modelOffered(refusals, "p/refused", "p/refused")).toBe(true);
    expect(modelOffered(refusals, "p/other", "p/refused")).toBe(true);
    expect(modelOffered(NO_REFUSALS, "p/refused", null)).toBe(true);
  });

  test("a refused mode hides unless it is current", () => {
    expect(isRefusedMode(refusals, "auto")).toBe(true);
    expect(modeOffered(refusals, "auto", "supervised")).toBe(false);
    expect(modeOffered(refusals, "auto", "auto")).toBe(true);
    expect(modeOffered(refusals, "full-access", "auto")).toBe(true);
  });

  test("effort refusals match by any of the model's ids, and model-less entries match all", () => {
    const forM = refusedEffortsFor(refusals, ["variant-1", "p/m"]);
    expect([...forM.efforts].sort()).toEqual(["max", "xhigh"]);
    expect(forM.none).toBe(false);
    const forOther = refusedEffortsFor(refusals, "p/other");
    expect([...forOther.efforts]).toEqual(["max"]);
    expect(refusedEffortsFor(refusals, null).efforts.has("max")).toBe(true);
  });

  test("a model that takes no effort refuses every step", () => {
    const plain = refusedEffortsFor(refusals, "p/plain");
    expect(plain.none).toBe(true);
    expect(offerableEfforts(["low", "high"], refusals, "p/plain", null)).toEqual({ steps: [], refused: new Set() });
    const current = offerableEfforts(["low", "high"], refusals, "p/plain", "high");
    expect(current.steps).toEqual(["high"]);
    expect([...current.refused]).toEqual(["high"]);
  });

  test("refused steps drop out; a refused current step stays, marked refused", () => {
    const offered = offerableEfforts(["low", "high", "xhigh", "max"], refusals, "p/m", "low");
    expect(offered.steps).toEqual(["low", "high"]);
    expect(offered.refused.size).toBe(0);
    const currentRefused = offerableEfforts(["low", "high", "xhigh", "max"], refusals, "p/m", "xhigh");
    expect(currentRefused.steps).toEqual(["low", "high", "xhigh"]);
    expect([...currentRefused.refused]).toEqual(["xhigh"]);
    expect(offerableEfforts(["low"], NO_REFUSALS, "p/m", "low").steps).toEqual(["low"]);
  });
});
