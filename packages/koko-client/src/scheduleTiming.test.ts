// The shared timing rules read the same on phone and computer (#732).
import { describe, expect, test } from "bun:test";
import { daysOfTiming, missedDefaultForKind } from "./scheduleTiming.ts";

describe("daysOfTiming", () => {
  test("daily is every day, weekly is sorted without repeats, the rest run on no set days", () => {
    expect(daysOfTiming({ kind: "daily", time: "09:00" })).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(daysOfTiming({ kind: "weekly", days: [5, 1, 1, 3], time: "09:00" })).toEqual([1, 3, 5]);
    expect(daysOfTiming({ kind: "once", at: "2026-12-21T09:00:00Z" })).toEqual([]);
    expect(daysOfTiming({ kind: "every_hours", hours: 4, from: "2026-12-21T09:00:00Z" })).toEqual([]);
    expect(daysOfTiming({ kind: "after_finish", minutes: 30 })).toEqual([]);
    expect(daysOfTiming({ kind: "cron", expr: "0 9 * * 1-5" })).toEqual([]);
  });

  test("a stored weekly day outside Sunday to Saturday names no weekday and drops", () => {
    expect(daysOfTiming({ kind: "weekly", days: [7, 1, -1, 8, 1.5, Number.NaN], time: "09:00" })).toEqual([1]);
    expect(daysOfTiming({ kind: "weekly", days: [7], time: "09:00" })).toEqual([]);
  });
});

describe("missedDefaultForKind", () => {
  test("clock times skip a missed run, intervals and one-time runs catch up once", () => {
    expect(missedDefaultForKind("daily")).toBe("skip");
    expect(missedDefaultForKind("weekly")).toBe("skip");
    expect(missedDefaultForKind("cron")).toBe("skip");
    expect(missedDefaultForKind("once")).toBe("run_once");
    expect(missedDefaultForKind("every_hours")).toBe("run_once");
    expect(missedDefaultForKind("after_finish")).toBe("run_once");
  });
});
