import { describe, expect, test } from "bun:test";
import { effortStatus, effortStatusLine } from "./effortStatus";

const line = (input: Parameters<typeof effortStatus>[0]) =>
  effortStatusLine(effortStatus(input), (tier) => tier[0]!.toUpperCase() + tier.slice(1));

describe("effortStatus", () => {
  test("multi-tier models keep the slider", () => {
    expect(effortStatus({ catalog: ["low", "high"], steps: ["low", "high"] })).toEqual({ kind: "slider" });
    expect(line({ catalog: ["low", "high"], steps: ["low", "high"] })).toBeNull();
  });

  test("a single tier is fixed and named", () => {
    expect(line({ catalog: ["high"], steps: ["high"], reported: true })).toBe("Fixed at High");
  });

  test("one step left after refusals still names its tier", () => {
    expect(line({ catalog: ["low", "high"], steps: ["high"] })).toBe("Fixed at High");
  });

  test("silence from the connection is unknown, never unsupported", () => {
    const text = line({ catalog: [], steps: [] });
    expect(text).toBe("No effort tier info from this connection");
    expect(text!.toLowerCase()).not.toContain("unsupported");
    expect(text!.toLowerCase()).not.toContain("not supported");
  });

  test("a source that reported no tiers says so", () => {
    expect(line({ catalog: [], steps: [], reported: true })).toBe("No effort tiers to choose");
  });

  test("a remembered no-effort refusal is known-none even without a report", () => {
    expect(line({ catalog: [], steps: [], refusedNone: true })).toBe("No effort tiers to choose");
  });

  test("catalog tiers that were all refused leave nothing to choose", () => {
    expect(line({ catalog: ["low", "high"], steps: [] })).toBe("No effort tiers to choose");
  });
});
