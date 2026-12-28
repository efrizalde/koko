import { describe, expect, test } from "bun:test";
import { compareSnoozed, isSnoozed, morningAfter, parseCustomSnooze, SNOOZE_PRESETS, snoozePatch, snoozePresetLabel, snoozeRestorePatch, snoozeStripText, wakeCountdown, wakeLabel } from "./snooze.ts";
import type { Thread } from "./types.ts";

const thread = (patch: Partial<Thread>): Thread => ({ id: "t", updated_at: "2026-12-15T00:00:00Z", ...patch }) as Thread;

describe("snooze presets", () => {
  const now = new Date(2026, 11, 15, 22, 30); // local Dec 15, 10:30pm
  test("minute presets are elapsed time", () => {
    const choice = SNOOZE_PRESETS[0]!.choice(now);
    expect("until" in choice && choice.until.getTime() - now.getTime()).toBe(30 * 60_000);
  });
  test("tomorrow morning is 9am on the next local calendar day", () => {
    const at = morningAfter(now, 1);
    expect([at.getDate(), at.getHours(), at.getMinutes()]).toEqual([16, 9, 0]);
  });
  test("far preset labels name the date, near ones stay short", () => {
    const byId = (id: string) => SNOOZE_PRESETS.find((p) => p.id === id)!;
    expect(snoozePresetLabel(byId("30m"), now)).toBe("30 minutes");
    expect(snoozePresetLabel(byId("tomorrow"), now)).toBe("Tomorrow morning");
    expect(snoozePresetLabel(byId("indefinitely"), now)).toBe("Indefinitely");
    const week = snoozePresetLabel(byId("next-week"), now);
    expect(week.startsWith("Next week \u00b7 ")).toBe(true);
    expect(week).toContain("22");
  });
  test("next week is 9am seven calendar days out, indefinite has no deadline", () => {
    const week = SNOOZE_PRESETS.find((p) => p.id === "next-week")!.choice(now);
    expect("until" in week && week.until.getDate()).toBe(22);
    expect(snoozePatch({ indefinitely: true })).toEqual({ snooze_indefinitely: true });
    // A timed patch carries the client clock so the daemon can shift the
    // deadline onto its own clock; a restore patch never does.
    const until = new Date(now.getTime() + 30 * 60_000);
    expect(snoozePatch({ until }, now)).toEqual({ snoozed_until: until.toISOString(), snooze_client_now: now.toISOString() });
  });
});

describe("isSnoozed and ordering", () => {
  const now = Date.parse("2026-12-15T12:00:00Z");
  test("a past deadline is already awake", () => {
    expect(isSnoozed(thread({ snoozed_until: "2026-12-15T11:00:00Z" }), now)).toBe(false);
    expect(isSnoozed(thread({ snoozed_until: "2026-12-15T13:00:00Z" }), now)).toBe(true);
    expect(isSnoozed(thread({ snoozed_indefinitely: true }), now)).toBe(true);
    expect(isSnoozed(thread({}), now)).toBe(false);
  });
  test("undo restores a live snooze, never an expired one", () => {
    expect(snoozeRestorePatch(thread({ snoozed_until: "2026-12-15T13:00:00Z" }), now)).toEqual({ snoozed_until: "2026-12-15T13:00:00Z" });
    expect(snoozeRestorePatch(thread({ snoozed_indefinitely: true }), now)).toEqual({ snooze_indefinitely: true });
    // The deadline passed while the Undo toast was up: it ended on time.
    expect(snoozeRestorePatch(thread({ snoozed_until: "2026-12-15T11:00:00Z" }), now)).toBeNull();
    expect(snoozeRestorePatch(thread({}), now)).toBeNull();
  });
  test("soonest wake first, indefinite last", () => {
    const rows = [
      thread({ id: "forever", snoozed_indefinitely: true }),
      thread({ id: "later", snoozed_until: "2026-12-16T09:00:00Z" }),
      thread({ id: "sooner", snoozed_until: "2026-12-15T13:00:00Z" }),
    ].sort(compareSnoozed);
    expect(rows.map((t) => t.id)).toEqual(["sooner", "later", "forever"]);
  });
});

describe("custom snooze parsing", () => {
  const now = new Date(2026, 11, 15, 12, 0);
  test("durations, tomorrow, indefinite", () => {
    const at = parseCustomSnooze("45m", now);
    expect(at && "until" in at && at.until.getTime() - now.getTime()).toBe(45 * 60_000);
    expect(parseCustomSnooze("2 hours", now)).not.toBeNull();
    expect(parseCustomSnooze("indefinitely", now)).toEqual({ indefinitely: true });
    const tomorrow = parseCustomSnooze("tomorrow 9am", now);
    expect(tomorrow && "until" in tomorrow && tomorrow.until.getHours()).toBe(9);
  });
  test("unreadable or past input snoozes nothing", () => {
    expect(parseCustomSnooze("whenever lol", now)).toBeNull();
    expect(parseCustomSnooze("", now)).toBeNull();
    expect(parseCustomSnooze("0m", now)).toBeNull();
    expect(parseCustomSnooze("2020-01-01", now)).toBeNull();
    // A duration that overflows the date range, or lands past the year the
    // wire format names plainly, is unreadable instead of a broken deadline.
    expect(parseCustomSnooze("999999999999999999999w", now)).toBeNull();
    expect(parseCustomSnooze("500000w", now)).toBeNull();
    expect(parseCustomSnooze("+010000-01-01", now)).toBeNull();
    expect(parseCustomSnooze("52w", now)).not.toBeNull();
  });
});

describe("wake labels", () => {
  test("countdown and indefinite", () => {
    const now = Date.parse("2026-12-15T12:00:00Z");
    expect(wakeCountdown(thread({ snoozed_until: "2026-12-15T12:25:00Z" }), now)).toBe("in 25m");
    expect(wakeCountdown(thread({ snoozed_indefinitely: true }), now)).toBe("indefinitely");
    expect(wakeLabel(thread({ snoozed_indefinitely: true }))).toBe("indefinitely");
  });
  test("strip text names the wake and that sending cancels", () => {
    const now = new Date(2026, 11, 15, 12, 0).getTime();
    const until = new Date(2026, 11, 15, 12, 25).toISOString();
    expect(snoozeStripText(thread({ snoozed_until: until }), now)).toMatch(/^Snoozed until .+ \(in 25m\)\. Sending cancels the reminder\.$/);
    expect(snoozeStripText(thread({ snoozed_indefinitely: true }), now)).toBe("Snoozed indefinitely. Sending cancels the snooze.");
  });
});
