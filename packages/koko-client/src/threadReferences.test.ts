import { describe, expect, test } from "bun:test";
import { threadAgeLabel } from "./threadReferences.ts";

describe("thread age label", () => {
  const now = Date.parse("2026-12-30T00:00:00Z");
  const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();

  test("promotes through weeks and months", () => {
    expect(threadAgeLabel(daysAgo(34), now)).toBe("4w");
    expect(threadAgeLabel(daysAgo(35), now)).toBe("1mo");
    expect(threadAgeLabel(daysAgo(359), now)).toBe("11mo");
  });

  test("never reads as zero years before the first year", () => {
    expect(threadAgeLabel(daysAgo(360), now)).toBe("12mo");
    expect(threadAgeLabel(daysAgo(364), now)).toBe("12mo");
    expect(threadAgeLabel(daysAgo(365), now)).toBe("1y");
    expect(threadAgeLabel(daysAgo(730), now)).toBe("2y");
  });
});
