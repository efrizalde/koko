// A day-and-time cron line reads as its days and time; richer lines stay unread.
import { describe, expect, test } from "bun:test";
import { cronDayAndTime } from "./cronTiming.ts";

describe("cronDayAndTime", () => {
  test("weekdays, day lists, weekends and every day", () => {
    expect(cronDayAndTime("30 8 * * 1-5")).toEqual({ days: [1, 2, 3, 4, 5], time: "08:30" });
    expect(cronDayAndTime("30 8 * * 1,2,3,4,5")).toEqual({ days: [1, 2, 3, 4, 5], time: "08:30" });
    expect(cronDayAndTime("30 18 * * 1,5")).toEqual({ days: [1, 5], time: "18:30" });
    expect(cronDayAndTime("0 10 * * 0,6")).toEqual({ days: [0, 6], time: "10:00" });
    expect(cronDayAndTime("15 9 * * *")).toEqual({ days: [0, 1, 2, 3, 4, 5, 6], time: "09:15" });
    expect(cronDayAndTime("0 9 * * 1")).toEqual({ days: [1], time: "09:00" });
  });

  test("names, Sunday as 7, mixed lists, spacing and aliases", () => {
    expect(cronDayAndTime("30 8 * * mon-fri")).toEqual({ days: [1, 2, 3, 4, 5], time: "08:30" });
    expect(cronDayAndTime("0 9 * * MON,wed")).toEqual({ days: [1, 3], time: "09:00" });
    expect(cronDayAndTime("0 9 * * 7")).toEqual({ days: [0], time: "09:00" });
    expect(cronDayAndTime("0 9 * * 5-7")).toEqual({ days: [0, 5, 6], time: "09:00" });
    expect(cronDayAndTime("0 9 * * 1-3,5")).toEqual({ days: [1, 2, 3, 5], time: "09:00" });
    expect(cronDayAndTime("  05\t08  *   *  1-5 ")).toEqual({ days: [1, 2, 3, 4, 5], time: "08:05" });
    expect(cronDayAndTime("@daily")).toEqual({ days: [0, 1, 2, 3, 4, 5, 6], time: "00:00" });
    expect(cronDayAndTime("@midnight")).toEqual({ days: [0, 1, 2, 3, 4, 5, 6], time: "00:00" });
    expect(cronDayAndTime("@weekly")).toEqual({ days: [0], time: "00:00" });
  });

  test("steps, several times, and date constraints stay unread", () => {
    for (const expr of [
      "*/10 * * * *",
      "0 */2 * * *",
      "0 9,17 * * 1-5",
      "0,30 9 * * 1-5",
      "0 9-17 * * 1-5",
      "0 9 * * 1-5/2",
      "0 9 1 * *",
      "0 9 * 1 *",
      "0 9 1 * 1",
      "@hourly",
      "@monthly",
      "@yearly",
    ]) {
      expect(cronDayAndTime(expr)).toBeNull();
    }
  });

  test("malformed lines stay unread", () => {
    for (const expr of ["", "0 9 * *", "0 9 * * 1 extra", "60 9 * * 1", "0 24 * * 1", "0 9 * * 8", "0 9 * * foo", "0 9 * * 5-1", "0 9 * * 1,,5", "0 9 * * 1-", "-5 9 * * 1"]) {
      expect(cronDayAndTime(expr)).toBeNull();
    }
  });
});
