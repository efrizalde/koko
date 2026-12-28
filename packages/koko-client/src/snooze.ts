// Snooze rules shared by desktop and mobile (#47). The daemon owns the state
// (`snoozed_until` / `snoozed_indefinitely` on the thread); clients compute
// preset deadlines in local time and render the wake time where the thread
// appears. Minute presets are elapsed time; "tomorrow morning" and "next
// week" are local wall-clock (9am), so they hold across timezone and DST
// changes between snoozing and waking.
import type { Thread } from "./types.ts";

/** A snooze choice: a deadline, or no deadline at all. */
export type SnoozeChoice = { until: Date } | { indefinitely: true };

export interface SnoozePreset {
  id: string;
  label: string;
  choice: (now: Date) => SnoozeChoice;
}

const minutes = (n: number) => (now: Date): SnoozeChoice => ({ until: new Date(now.getTime() + n * 60_000) });

/** 9am local time, `days` calendar days after `now`'s local date. */
export function morningAfter(now: Date, days: number): Date {
  const at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, 9, 0, 0, 0);
  return at;
}

export const SNOOZE_PRESETS: readonly SnoozePreset[] = [
  { id: "30m", label: "30 minutes", choice: minutes(30) },
  { id: "1h", label: "1 hour", choice: minutes(60) },
  { id: "2h", label: "2 hours", choice: minutes(120) },
  { id: "tomorrow", label: "Tomorrow morning", choice: (now) => ({ until: morningAfter(now, 1) }) },
  { id: "next-week", label: "Next week", choice: (now) => ({ until: morningAfter(now, 7) }) },
  { id: "indefinitely", label: "Indefinitely", choice: () => ({ indefinitely: true }) },
];

/** Preset label for menus and dialogs. A choice a week or more out names
 * its date ("Next week \u00b7 Dec 22") so picking it needs no date math;
 * near presets keep their short label. */
export function snoozePresetLabel(preset: SnoozePreset, now = new Date()): string {
  const choice = preset.choice(now);
  if (!("until" in choice)) return preset.label;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(choice.until) - day(now)) / 86_400_000);
  if (days < 7) return preset.label;
  const date = choice.until.toLocaleDateString([], { month: "short", day: "numeric" });
  return `${preset.label} \u00b7 ${date}`;
}

/** The `threads.update` patch a choice sends. A timed choice also carries
 * the client's clock reading: the deadline was computed on that clock, and
 * the daemon shifts it by the difference from its own, so a preset keeps its
 * length when the two clocks disagree. */
export function snoozePatch(
  choice: SnoozeChoice,
  now = new Date(),
): { snoozed_until: string; snooze_client_now: string } | { snooze_indefinitely: true } {
  return "indefinitely" in choice
    ? { snooze_indefinitely: true }
    : { snoozed_until: choice.until.toISOString(), snooze_client_now: now.toISOString() };
}

/** The patch that wakes a thread (manual Wake, Undo of a snooze, Return now). */
export const WAKE_PATCH = { snoozed_until: null, snooze_indefinitely: false } as const;

/** Whether the thread is snoozed right now. A deadline already past is awake,
 * even before the daemon's sweep publishes the wake. */
export function isSnoozed(thread: Pick<Thread, "snoozed_until" | "snoozed_indefinitely">, now = Date.now()): boolean {
  if (thread.snoozed_indefinitely) return true;
  if (!thread.snoozed_until) return false;
  const at = Date.parse(thread.snoozed_until);
  return !Number.isNaN(at) && at > now;
}

/**
 * The patch that puts a thread back to the snooze it had, for Undo. It sends
 * no clock reading: the stored deadline is already on the daemon's clock and
 * must come back exactly. Archiving
 * ends a snooze, so the archive Undo reapplies it, and a Wake Undo does the
 * same. Null when there is nothing to restore, including a deadline that
 * passed while the Undo toast was up: that snooze already ended on time.
 */
export function snoozeRestorePatch(
  thread: Pick<Thread, "snoozed_until" | "snoozed_indefinitely">,
  now = Date.now(),
): { snooze_indefinitely: true } | { snoozed_until: string } | null {
  if (thread.snoozed_indefinitely) return { snooze_indefinitely: true };
  if (thread.snoozed_until && isSnoozed(thread, now)) return { snoozed_until: thread.snoozed_until };
  return null;
}

/**
 * Where snoozing the open thread advances to, from the active thread ids in
 * sidebar order: the next one after it, wrapping to the first when it is
 * last, so triage never stays on the snoozed thread while another active
 * thread exists. Null when it is the only active thread. A current id the
 * list leaves out (already snoozed, changing its time) advances to the first.
 */
export function snoozeAdvanceTarget(ids: readonly string[], currentId: string): string | null {
  const at = ids.indexOf(currentId);
  if (at < 0) return ids[0] ?? null;
  return ids[at + 1] ?? (at > 0 ? ids[0]! : null);
}

/** Snoozed order: soonest wake first, indefinite last, then most recent. */
export function compareSnoozed(a: Thread, b: Thread): number {
  const wake = (t: Thread) => (t.snoozed_indefinitely || !t.snoozed_until ? Infinity : Date.parse(t.snoozed_until));
  return wake(a) - wake(b) || b.updated_at.localeCompare(a.updated_at);
}

const clock = (at: Date) =>
  at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

/** "until 3:30 PM", "until tomorrow 9:00 AM", "until Mon 9:00 AM", "indefinitely". */
export function wakeLabel(thread: Pick<Thread, "snoozed_until" | "snoozed_indefinitely">, now = new Date()): string {
  if (thread.snoozed_indefinitely) return "indefinitely";
  if (!thread.snoozed_until) return "";
  const at = new Date(thread.snoozed_until);
  if (Number.isNaN(at.getTime())) return "";
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(at) - day(now)) / 86_400_000);
  if (days <= 0) return `until ${clock(at)}`;
  if (days === 1) return `until tomorrow ${clock(at)}`;
  if (days < 7) return `until ${at.toLocaleDateString([], { weekday: "short" })} ${clock(at)}`;
  return `until ${at.toLocaleDateString([], { month: "short", day: "numeric" })} ${clock(at)}`;
}

/** "in 25m", "in 2h 10m", "in 3d" for the composer countdown strip. */
export function wakeCountdown(thread: Pick<Thread, "snoozed_until" | "snoozed_indefinitely">, now = Date.now()): string {
  if (thread.snoozed_indefinitely) return "indefinitely";
  if (!thread.snoozed_until) return "";
  const left = Date.parse(thread.snoozed_until) - now;
  if (Number.isNaN(left) || left <= 0) return "now";
  const mins = Math.ceil(left / 60_000);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return mins % 60 ? `in ${hours}h ${mins % 60}m` : `in ${hours}h`;
  return `in ${Math.floor(hours / 24)}d`;
}

/**
 * The composer strip line on a snoozed thread, identical on desktop and
 * mobile: the wake time and countdown, and that sending cancels it.
 * Callers show it only while `isSnoozed` holds.
 */
export function snoozeStripText(thread: Pick<Thread, "snoozed_until" | "snoozed_indefinitely">, now = Date.now()): string {
  if (thread.snoozed_indefinitely) return "Snoozed indefinitely. Sending cancels the snooze.";
  return `Snoozed ${wakeLabel(thread, new Date(now))} (${wakeCountdown(thread, now)}). Sending cancels the reminder.`;
}

const DURATION = /^(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks)$/i;
const UNIT_MS: Record<string, number> = {
  m: 60_000, min: 60_000, mins: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hr: 3_600_000, hrs: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
  w: 604_800_000, week: 604_800_000, weeks: 604_800_000,
};

/** A deadline the patch can name: a real date, in the future, year at most 9999. */
function representable(at: Date, now: Date): boolean {
  return !Number.isNaN(at.getTime()) && at.getTime() > now.getTime() && at.getFullYear() <= 9999;
}

/**
 * Read a custom snooze: a duration ("45m", "2 hours", "3d"), "tomorrow" or
 * "tomorrow 9am", "next week", "indefinitely", or a date/time the platform
 * parses. Null when it cannot be read or is not in the future: the caller
 * shows an error and snoozes nothing, never reusing the last duration.
 */
export function parseCustomSnooze(text: string, now = new Date()): SnoozeChoice | null {
  const input = text.trim().toLowerCase();
  if (!input) return null;
  if (input === "indefinitely" || input === "indefinite" || input === "forever") return { indefinitely: true };
  if (input === "tomorrow" || /^tomorrow\s+(9\s*(am)?|morning)$/.test(input)) return { until: morningAfter(now, 1) };
  if (input === "next week") return { until: morningAfter(now, 7) };
  const duration = DURATION.exec(input);
  if (duration) {
    const ms = Number(duration[1]) * UNIT_MS[duration[2]!.toLowerCase()]!;
    if (!(ms > 0)) return null;
    const until = new Date(now.getTime() + ms);
    // A huge duration overflows the date range or lands past the year the
    // wire format names plainly; that input is unreadable, not a snooze.
    return representable(until, now) ? { until } : null;
  }
  const at = new Date(text.trim());
  return representable(at, now) ? { until: at } : null;
}
