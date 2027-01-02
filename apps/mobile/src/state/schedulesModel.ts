// Schedules on the phone: what one row says. The list across machines, with pause, resume and run now on the row and
// creating, editing, deleting and approving in the editor (`app/schedule-edit.tsx`). The words follow the desktop's
// (`apps/gpuix/src/schedules/format.ts`), with day names joined by hand: Hermes has no `Intl.ListFormat`. Pure, so the
// rules are tested alone.
import { cronDayAndTime } from "../../../../packages/koko-client/src/cronTiming";
import { clipGraphemesWithin } from "../../../../packages/koko-client/src/text.ts";
import { proposalApproved, type MachineId, type Schedule, type ScheduleRun, type SchedulesChangedNotification, type ScheduleTiming } from "../../../../packages/koko-client/src/types";

/** A schedule as the phone lists it: the machine that keeps it, and whether that list is the last known copy. */
export type ListedSchedule = Schedule & { holder: MachineId; unavailable?: boolean };

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAYS = "1,2,3,4,5";

/** "Monday", "Monday and Friday", "Monday, Wednesday, and Friday". */
export function joinWords(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const weekdayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const shortDateFormat = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });

/** A stored date the phone can read, or null. Cached lists restore without item checks, so one unreadable date must read as absent, never throw and take the whole list down. */
const readableDate = (iso: string): Date | null => {
  const at = new Date(iso);
  return Number.isFinite(at.getTime()) ? at : null;
};

/** "09:00" → "9:00 AM" (or "09:00" where the phone uses a 24-hour clock). An unreadable time is shown as written, like an unknown zone, instead of rolling over or throwing. */
export function clockLabel(time: string): string {
  const [hour, minute] = time.split(":").map(Number);
  if (hour === undefined || minute === undefined || !Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) return time;
  return timeFormat.format(new Date(2000, 0, 1, hour, minute));
}

/** "Weekdays at 9:00 AM", "Every 4 hours", "Once, Thu, Dec 3". The clock time is the schedule's own time zone's. */
export function timingShort(timing: ScheduleTiming): string {
  switch (timing.kind) {
    case "once": {
      const at = readableDate(timing.at);
      return at ? `Once, ${shortDateFormat.format(at)}` : "Once";
    }
    case "every_hours":
      if (!Number.isFinite(timing.hours) || timing.hours <= 0) return "Custom timing";
      return timing.hours === 1 ? "Every hour" : `Every ${timing.hours} hours`;
    case "after_finish":
      if (!Number.isFinite(timing.minutes) || timing.minutes <= 0) return "Custom timing";
      return timing.minutes === 1 ? "1 min after it finishes" : `${timing.minutes} min after it finishes`;
    case "daily":
      return `Every day at ${clockLabel(timing.time)}`;
    case "weekly":
      return weeklyShort(timing.days, timing.time);
    case "cron": {
      const read = cronDayAndTime(timing.expr);
      return read ? weeklyShort(read.days, read.time) : "Custom timing";
    }
  }
}

function weeklyShort(daySet: readonly number[], time: string): string {
  const sorted = [...new Set(daySet.filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
  if (daySet.length && !sorted.length) return "Custom timing";
  const at = clockLabel(time);
  if (sorted.length === 7) return `Every day at ${at}`;
  if (sorted.join() === WEEKDAYS) return `Weekdays at ${at}`;
  if (sorted.join() === "0,6") return `Weekends at ${at}`;
  if (sorted.length === 0) return "On no days yet";
  if (sorted.length === 1) return `${DAY_NAMES[sorted[0]!]}s at ${at}`;
  return `${joinWords(sorted.map((d) => DAY_NAMES[d]!.slice(0, 3)))} at ${at}`;
}

/**
 * A time zone as a place and its offset now: "Berlin (GMT+2)", "Jakarta (GMT+7)", "UTC".
 * Never the raw zone id, which reads like a setting instead of a place (#732). An unknown
 * id is shown as written, so a bad stored value stays visible instead of being hidden.
 */
export function zoneLabel(zone: string, now = new Date()): string {
  if (!zone) return "";
  if (zone === "UTC") return "UTC";
  const place = zone.split("/").pop()!.replace(/_/g, " ");
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(now);
    const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
    const minutes = Math.round((asUtc - Math.floor(now.getTime() / 1000) * 1000) / 60_000);
    if (minutes === 0) return `${place} (GMT)`;
    const sign = minutes > 0 ? "+" : "-";
    const abs = Math.abs(minutes);
    const rest = abs % 60;
    return `${place} (GMT${sign}${Math.floor(abs / 60)}${rest ? `:${String(rest).padStart(2, "0")}` : ""})`;
  } catch {
    return zone;
  }
}

/** A clock time in the timing is read in the schedule's time zone; one that isn't the phone's is named after it. */
export function timingLine(schedule: Pick<Schedule, "timing" | "time_zone">, phoneZone: string): string {
  const short = timingShort(schedule.timing);
  const clocked = schedule.timing.kind === "daily" || schedule.timing.kind === "weekly" || (schedule.timing.kind === "cron" && !!cronDayAndTime(schedule.timing.expr));
  return clocked && schedule.time_zone && phoneZone && schedule.time_zone !== phoneZone ? `${short} (${zoneLabel(schedule.time_zone)})` : short;
}

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** In the phone's time zone: "Today 9:00 AM", "Tomorrow 9:00 AM", "Fri 9:00 AM" within a week, else "Dec 4, 9:00 AM". */
export function whenLabel(iso: string, now = new Date()): string {
  const at = readableDate(iso);
  if (!at) return "";
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (sameDay(at, now)) return `Today ${timeFormat.format(at)}`;
  if (sameDay(at, tomorrow)) return `Tomorrow ${timeFormat.format(at)}`;
  const ahead = (at.getTime() - now.getTime()) / 86_400_000;
  if (ahead > 0 && ahead < 6) return weekdayFormat.format(at);
  return dateFormat.format(at);
}

/**
 * One past run's second line in the editor, as on the desktop: when it started, how late it was
 * (with its due time and delay, #561), then why it ended as it did or where it ran. An on-time
 * run has no late note, so its line is unchanged.
 */
export function runHistoryLine(run: Pick<ScheduleRun, "started_at" | "late_note" | "reason" | "machine_name">, now = new Date()): string {
  return [whenLabel(run.started_at, now), run.late_note, run.reason ?? run.machine_name].filter(Boolean).join(" · ");
}

/** What a finished one-time schedule's page says about its automatic removal (#1523), as the desktop words it. */
export function cleanupNote(schedule: Pick<Schedule, "cleanup_at">): string | null {
  const at = schedule.cleanup_at ? readableDate(schedule.cleanup_at) : null;
  if (!at) return null;
  return `Done. Removed with its run history on ${shortDateFormat.format(at)} unless you edit or run it. Its threads and files are kept.`;
}

/** An agent's proposal (#770) whose current content nobody approved yet. */
export function waitingProposal(schedule: Pick<Schedule, "proposal">): boolean {
  return !!schedule.proposal && !proposalApproved(schedule.proposal);
}

/**
 * A schedule that waits for approval before it may run: a shared one (#300) on the computer
 * that keeps it, or an agent's proposal (#770). Neither offers run actions until approved.
 */
export function needsApproval(schedule: Pick<Schedule, "repo" | "proposal">): boolean {
  const repo = schedule.repo;
  return (!!repo && !repo.retired_at && !!repo.content_hash && repo.approved_hash !== repo.content_hash) || waitingProposal(schedule);
}

/**
 * Which machine has to be awake for a run: the one that keeps the timer, and the one that runs it when that is another.
 * `holder` is the keeping machine's id and `keeper` its name.
 */
export function awakeLine(schedule: Pick<Schedule, "machine">, holder: MachineId, keeper: string): string {
  const machine = schedule.machine;
  if (machine.kind === "home" || (machine.kind === "fixed" && machine.machine_id === holder)) return `Needs ${keeper} awake`;
  if (machine.kind === "fixed") return `Needs ${keeper} and ${machine.name} online`;
  return `Needs ${keeper} awake · runs on any computer`;
}

export type RowTone = "normal" | "muted" | "danger";

export interface ScheduleRowModel {
  /** How often, or what holds it: a pause, a wait, a failed run, an away machine. */
  line: { text: string; tone: RowTone };
  /** "Next run Today 9:00 AM · Needs fedora awake". */
  detail: string;
  /** Pause, Resume and Run now, or why not. */
  canPause: boolean;
  canResume: boolean;
  canRun: boolean;
  /** The editor opens (read-only there when the keeper is away or the repository keeps it). */
  canEdit: boolean;
  /** Why the actions can't be taken now, said on the row's menu. */
  blocked?: string;
  /** Failed runs nobody has opened yet; badged on the row until seen. */
  unseenFailed: number;
}

/** What one row says and offers. `keeper` is the name of the machine that keeps it. */
export function scheduleRow(schedule: ListedSchedule, keeper: string, phoneZone: string, now = new Date()): ScheduleRowModel {
  const timing = timingLine(schedule, phoneZone);
  const awake = awakeLine(schedule, schedule.holder, keeper);
  const approval = needsApproval(schedule);
  const proposal = waitingProposal(schedule);
  const retired = !!schedule.repo?.retired_at;
  const blocked = schedule.unavailable
    ? `${keeper} is offline. This is its last known copy; try again when it’s back.`
    : approval
      ? "Review and approve it first."
      : retired
        ? "It was removed from the repository, so it won’t run again."
        : undefined;
  const actionable = !blocked;
  const base = { canPause: actionable && schedule.enabled, canResume: actionable && !schedule.enabled, canRun: actionable, canEdit: true, unseenFailed: schedule.unseen_failed_runs ?? 0, ...(blocked ? { blocked } : {}) };
  const nextLabel = schedule.enabled && schedule.next_run_at && !schedule.unavailable && !approval ? whenLabel(schedule.next_run_at, now) : "";
  const next = nextLabel ? `Next run ${nextLabel}` : "";
  const cleanupAt = schedule.cleanup_at ? readableDate(schedule.cleanup_at) : null;
  const detail = [next, awake, schedule.last_run?.late_note ?? ""].filter(Boolean).join(" · ");
  const line = ((): ScheduleRowModel["line"] => {
    // A waiting proposal stays marked as one even from the last known copy (#770):
    // offline must not make it read like a normal schedule that merely cannot load.
    if (proposal && schedule.unavailable) return { text: `Needs your approval · ${keeper} is offline`, tone: "danger" };
    if (schedule.unavailable) return { text: `${keeper} is offline · last known: ${timing}`, tone: "muted" };
    if (proposal) return { text: "Needs your approval", tone: "danger" };
    if (approval) return { text: `Needs approval on ${keeper}`, tone: "muted" };
    if (retired) return { text: "Removed from the repository", tone: "muted" };
    if (schedule.waiting_reason) return { text: schedule.waiting_reason.startsWith("Waiting for a slot") ? "Waiting for a slot" : `Waiting for ${keeper} to wake`, tone: "muted" };
    // A daemon pause (#460) outranks the failed run that caused it, as on the desktop.
    if (!schedule.enabled && schedule.paused_reason) {
      return schedule.paused_reason.startsWith("Paused after")
        ? { text: "Paused · needs permission", tone: "danger" }
        : { text: "Paused · its thread moved", tone: "muted" };
    }
    if (schedule.last_run?.outcome === "failed") {
      const reason = failedReason(schedule);
      const what = schedule.last_run.thread_id ? "Last run failed" : "Last run didn’t start";
      return { text: reason ? `${what}: ${reason}` : `${what} · ${timing}`, tone: "danger" };
    }
    if (!schedule.enabled) return { text: `Paused · ${timing}`, tone: "muted" };
    if (schedule.timing.kind === "once" && !schedule.next_run_at)
      return { text: cleanupAt ? `Done · removed ${shortDateFormat.format(cleanupAt)}` : "Done", tone: "muted" };
    return { text: timing, tone: "normal" };
  })();
  return { line, detail, ...base };
}

/** The machine groups the list shows, each machine's schedules newest first. Machines with none are left out. */
export function groupByMachine<M extends { machineId: MachineId }>(schedules: readonly ListedSchedule[], machines: readonly M[]): { machine: M; schedules: ListedSchedule[]; offline: boolean }[] {
  const groups: { machine: M; schedules: ListedSchedule[]; offline: boolean }[] = [];
  for (const machine of machines) {
    // Newest first, with finished one-time schedules due for cleanup after the rest (#1523), as on the desktop.
    const mine = schedules
      .filter((s) => s.holder === machine.machineId)
      .sort((a, b) => Number(!!a.cleanup_at) - Number(!!b.cleanup_at) || b.created_at.localeCompare(a.created_at));
    if (mine.length) groups.push({ machine, schedules: mine, offline: mine.every((s) => s.unavailable) });
  }
  return groups;
}

/** Each machine's last list, merged: an away machine's rows are its saved copy, marked unavailable. */
export function mergeLists(lists: Readonly<Record<MachineId, { schedules: readonly Schedule[]; offline: boolean }>>): ListedSchedule[] {
  return Object.entries(lists).flatMap(([holder, list]) => list.schedules.map((schedule) => ({ ...schedule, holder, ...(list.offline ? { unavailable: true } : {}) })));
}

/** Why the last run failed, one bounded line, or "" when the daemon recorded none. */
export function failedReason(schedule: Pick<Schedule, "last_run">): string {
  const reason = schedule.last_run?.outcome === "failed" ? (schedule.last_run.reason ?? "").replace(/\s+/g, " ").trim() : "";
  // Cut on a grapheme boundary so an emoji at the limit stays whole.
  return clipGraphemesWithin(reason, 120);
}

export type ScheduleLists = Readonly<Record<MachineId, { schedules: readonly Schedule[]; offline: boolean }>>;

/**
 * One keeper's live change applied to its list: a created, edited, paused, or run schedule is
 * upserted in place, a deleted one leaves. Other machines' lists are untouched, and a change
 * from a machine that is back clears its last-known mark.
 */
export function applyScheduleChange(
  lists: ScheduleLists,
  holder: MachineId,
  change: SchedulesChangedNotification,
): Record<MachineId, { schedules: Schedule[]; offline: boolean }> {
  const next: Record<MachineId, { schedules: Schedule[]; offline: boolean }> = {};
  for (const [id, list] of Object.entries(lists)) next[id] = { schedules: [...list.schedules], offline: list.offline };
  const list = next[holder] ?? { schedules: [], offline: false };
  if (change.deleted_id) list.schedules = list.schedules.filter((s) => s.id !== change.deleted_id);
  if (change.schedule) {
    list.schedules = [...list.schedules.filter((s) => s.id !== change.schedule!.id), change.schedule];
    list.offline = false;
  }
  next[holder] = list;
  return next;
}

/**
 * Undo an optimistic pause or resume after the keeper refused: only the enabled flag goes back,
 * and only while the row still shows the optimistic value, so a live change that landed meanwhile
 * keeps its other fields.
 */
export function rollbackEnabled(
  lists: ScheduleLists,
  holder: MachineId,
  id: string,
  optimistic: boolean,
  previous: boolean,
): Record<MachineId, { schedules: Schedule[]; offline: boolean }> {
  const next: Record<MachineId, { schedules: Schedule[]; offline: boolean }> = {};
  for (const [machine, list] of Object.entries(lists)) {
    next[machine] = {
      offline: list.offline,
      schedules: list.schedules.map((s) =>
        machine === holder && s.id === id && s.enabled === optimistic ? { ...s, enabled: previous } : s,
      ),
    };
  }
  return next;
}
