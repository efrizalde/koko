// Schedule timing rules both editors share (#732), so the phone and the
// computer cannot drift: which days a timing runs on, and what a new
// schedule does about runs it missed while its keeper was asleep.
import type { ScheduleMissed, ScheduleTiming } from "./types.ts";

/** Days a timing runs on, sorted with repeats dropped; daily is every day. */
export function daysOfTiming(timing: ScheduleTiming): number[] {
  if (timing.kind === "daily") return [0, 1, 2, 3, 4, 5, 6];
  if (timing.kind === "weekly") return [...new Set(timing.days)].sort((a, b) => a - b);
  return [];
}

/**
 * What a new schedule does about a missed run, by timing kind: clock times
 * skip what was missed, intervals and one-time runs catch up once.
 */
export function missedDefaultForKind(kind: ScheduleTiming["kind"]): ScheduleMissed {
  return kind === "daily" || kind === "weekly" || kind === "cron" ? "skip" : "run_once";
}
