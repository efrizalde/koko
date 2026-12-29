// The schedule editor's rules (#732), pure so they are tested alone: how a timing choice is carried
// over, when a form is dirty, how an outside change is followed, and what a draft still needs.
// The screen (`app/schedule-edit.tsx`) owns the fields; the daemon owns the truth, including the
// next-runs preview this model only words.
import { cleanLinkPrompt } from "../../../../packages/koko-client/src/promptLinks.ts";
import type {
  MachineId,
  PermissionMode,
  ScheduleDraft,
  ScheduleRun,
  ScheduleTiming,
} from "../../../../packages/koko-client/src/types";
import { templatePrefill, type ScheduleTemplate } from "../../../../packages/koko-client/src/scheduleTemplates";
import { daysOfTiming, missedDefaultForKind } from "../../../../packages/koko-client/src/scheduleTiming";
import { zoneLabel, type ListedSchedule } from "./schedulesModel";

/** The timing choices the editor offers. Daily is Days with every day picked. */
export type TimingChoice = "days" | "hours" | "once" | "after_finish" | "cron";

export const TIMING_CHOICES: readonly { value: TimingChoice; label: string }[] = [
  { value: "days", label: "Days" },
  { value: "hours", label: "Hours" },
  { value: "once", label: "Once" },
  { value: "after_finish", label: "After finish" },
  { value: "cron", label: "Cron" },
];

export function choiceOf(timing: ScheduleTiming): TimingChoice {
  switch (timing.kind) {
    case "daily":
    case "weekly":
      return "days";
    case "every_hours":
      return "hours";
    case "once":
      return "once";
    case "after_finish":
      return "after_finish";
    case "cron":
      return "cron";
  }
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local `YYYY-MM-DD` and `HH:MM` of an instant, for the Once fields. A past instant stays as it is. */
export function onceParts(iso: string): { date: string; time: string } {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return { date: "", time: "09:00" };
  return {
    date: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`,
    time: `${pad(at.getHours())}:${pad(at.getMinutes())}`,
  };
}

/** The instant the Once fields name, or null when they do not name one. Past is kept, not rolled forward. */
export function onceFromParts(date: string, time: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return null;
  const at = new Date(`${date}T${time}:00`);
  // A rolled-over date (Feb 31) is not the date that was typed, and a time
  // inside a daylight saving gap rolls forward an hour instead of naming
  // the time that was picked. Neither is the instant that was asked for.
  const parts = Number.isNaN(at.getTime()) ? null : onceParts(at.toISOString());
  if (!parts || parts.date !== date || parts.time !== time) return null;
  return at.toISOString();
}

/** The time of day a timing runs at, carried into the next choice. */
function timeOf(timing: ScheduleTiming): string {
  if (timing.kind === "daily" || timing.kind === "weekly") return timing.time;
  if (timing.kind === "once") return onceParts(timing.at).time;
  return "09:00";
}

/** The timing a choice starts with, carrying the time of day (and the interval) over from `from`. */
export function timingForChoice(choice: TimingChoice, from: ScheduleTiming, now = new Date()): ScheduleTiming {
  const time = timeOf(from);
  switch (choice) {
    case "days":
      return from.kind === "daily" || from.kind === "weekly"
        ? from
        : { kind: "weekly", days: [1, 2, 3, 4, 5], time };
    case "hours":
      return {
        kind: "every_hours",
        hours: from.kind === "every_hours" ? from.hours : from.kind === "after_finish" ? Math.max(1, Math.round(from.minutes / 60)) : 4,
        from: from.kind === "every_hours" ? from.from : now.toISOString(),
      };
    case "once": {
      if (from.kind === "once") return from;
      const at = new Date(now.getTime() + 86_400_000);
      const [hour, minute] = time.split(":").map(Number);
      at.setHours(hour ?? 9, minute ?? 0, 0, 0);
      return { kind: "once", at: at.toISOString() };
    }
    case "after_finish":
      return {
        kind: "after_finish",
        minutes: from.kind === "after_finish" ? from.minutes : from.kind === "every_hours" ? from.hours * 60 : 30,
      };
    case "cron":
      return from.kind === "cron"
        ? from
        : { kind: "cron", expr: `${Number(time.slice(3, 5))} ${Number(time.slice(0, 2))} * * 1-5` };
  }
}

/** Days a Days timing runs on; daily is every day. Shared with the computer editor. */
export const daysOf = daysOfTiming;

/**
 * Tap a day chip. At least one day stays picked: dropping the last one changes nothing, so the
 * form can say why instead of saving a schedule that never runs.
 */
export function toggleDay(timing: ScheduleTiming, day: number): ScheduleTiming {
  if (timing.kind !== "daily" && timing.kind !== "weekly") return timing;
  const days = daysOf(timing);
  const next = days.includes(day) ? days.filter((d) => d !== day) : [...days, day].sort((a, b) => a - b);
  if (next.length === 0) return timing;
  return next.length === 7 ? { kind: "daily", time: timing.time } : { kind: "weekly", days: next, time: timing.time };
}

/** Clock times skip what was missed; intervals and one-time runs catch up once. Shared rule, by choice. */
export function missedDefault(choice: TimingChoice): ScheduleDraft["missed"] {
  return missedDefaultForKind(choice === "days" ? "weekly" : choice === "hours" ? "every_hours" : choice);
}

/**
 * A listed schedule as the form edits it. "Home" is named as the machine that keeps it, so the
 * Computer picker shows a real computer; saving it back unchanged keeps the stored form (the
 * screen compares against this draft and only moves when the computer actually changes).
 * Script and pre-run check ride along untouched: the phone does not edit them yet.
 */
export function draftOfSchedule(schedule: ListedSchedule, keeperName: string): ScheduleDraft {
  return {
    name: schedule.name,
    prompt: schedule.prompt,
    pre_run_check: schedule.pre_run_check ?? null,
    script: schedule.script ?? null,
    project_id: schedule.project_id,
    provider: schedule.provider,
    model: schedule.model ?? null,
    effort: schedule.effort ?? null,
    permission_mode: schedule.permission_mode ?? null,
    machine:
      schedule.machine.kind === "home"
        ? { kind: "fixed", machine_id: schedule.holder, name: keeperName }
        : schedule.machine,
    timing: schedule.timing,
    time_zone: schedule.time_zone,
    thread_policy: schedule.thread_policy,
    delivery: schedule.delivery ?? "queue",
    missed: schedule.missed,
    enabled: schedule.enabled,
  };
}

/** A new schedule's starting draft: weekdays at 9 on the chosen computer. An empty zone follows the keeper. */
export function newDraft(input: {
  projectId: string;
  provider: ScheduleDraft["provider"];
  machine: ScheduleDraft["machine"];
  timeZone: string;
  permission?: PermissionMode | null;
}): ScheduleDraft {
  return {
    name: "",
    prompt: "",
    pre_run_check: null,
    script: null,
    project_id: input.projectId,
    provider: input.provider,
    model: null,
    effort: null,
    permission_mode: input.permission ?? "supervised",
    machine: input.machine,
    timing: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
    time_zone: input.timeZone,
    thread_policy: "new_each",
    delivery: "queue",
    missed: "skip",
    enabled: true,
  };
}

/**
 * A starter template (#301) over a blank draft: name, prompt and timing prefilled, everything else
 * (computer, project, agent) as a manually started schedule gets it. The form's baseline stays the
 * blank draft, so the prefill is dirty and unsaved: Create works as-is, leaving asks first, and
 * nothing exists until the person saves.
 */
export function applyTemplate(blank: ScheduleDraft, template: ScheduleTemplate): ScheduleDraft {
  const prefill = templatePrefill(template);
  return { ...blank, name: prefill.name, prompt: prefill.prompt, timing: prefill.timing, missed: missedDefault(choiceOf(prefill.timing)) };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

/** Whether the form differs from the copy it was opened (or last saved) from. */
export function isDirty(draft: ScheduleDraft, baseline: ScheduleDraft): boolean {
  return canonical(draft) !== canonical(baseline);
}

/**
 * An outside change (paused elsewhere, edited on the computer) replaces the form only while it is
 * untouched. A dirty form keeps the person's edits and reports that it did not follow.
 */
export function followExternal(
  draft: ScheduleDraft,
  baseline: ScheduleDraft,
  external: ScheduleDraft,
): { draft: ScheduleDraft; baseline: ScheduleDraft; followed: boolean } {
  if (isDirty(draft, baseline)) return { draft, baseline, followed: false };
  return { draft: external, baseline: external, followed: true };
}

export function validTimeZone(zone: string): boolean {
  if (!zone) return true;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** What still stops a save, worded for the person, or null when the draft can go to the daemon. */
export function validateDraft(draft: ScheduleDraft, now = new Date()): string | null {
  if (!draft.prompt.trim() && !draft.script?.trim()) return "Write what the agent should do each time.";
  if (!draft.project_id) return "Choose a project for this schedule.";
  const timing = draft.timing;
  if (timing.kind === "weekly" && timing.days.length === 0) return "Pick at least one day.";
  if ((timing.kind === "daily" || timing.kind === "weekly") && !/^([01]\d|2[0-3]):[0-5]\d$/.test(timing.time))
    return "Pick a time of day, like 09:00.";
  if (timing.kind === "every_hours" && (!Number.isInteger(timing.hours) || timing.hours < 1 || timing.hours > 168))
    return "Hours between runs must be from 1 to 168.";
  if (timing.kind === "after_finish" && (!Number.isInteger(timing.minutes) || timing.minutes < 1 || timing.minutes > 10_080))
    return "Minutes after it finishes must be from 1 to 10080.";
  if (timing.kind === "cron" && !timing.expr.trim()) return "Write a cron line, like 30 9 * * 1-5.";
  if (timing.kind === "once") {
    const at = new Date(timing.at);
    if (Number.isNaN(at.getTime())) return "Pick a date and time.";
    if (at.getTime() <= now.getTime()) return "That time has passed. Pick one in the future.";
  }
  if (!validTimeZone(draft.time_zone)) return `“${draft.time_zone}” is not a time zone Koko knows.`;
  return null;
}

export type PreviewState =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "past"; message: string }
  | { kind: "times"; times: string[] };

/**
 * The next-runs preview as the form shows it. The daemon's preview is the truth; an empty preview
 * with no error is a time that has passed, named as such instead of a blank.
 */
export function previewState(
  preview: { times: string[]; error?: string | null } | null,
  timing: ScheduleTiming,
  now = new Date(),
): PreviewState {
  if (timing.kind === "once" && new Date(timing.at).getTime() <= now.getTime())
    return { kind: "past", message: "That time has passed. Pick one in the future." };
  if (!preview) return { kind: "loading" };
  if (preview.error) return { kind: "error", message: preview.error };
  if (preview.times.length === 0)
    return { kind: "past", message: "That time has passed. Pick one in the future." };
  return { kind: "times", times: preview.times };
}

/** The hash an Approve tap approves: the shared entry's, else the proposal's, else nothing to approve. */
export function approvalHash(schedule: ListedSchedule): string | null {
  if (schedule.repo && !schedule.repo.retired_at && schedule.repo.content_hash && schedule.repo.approved_hash !== schedule.repo.content_hash)
    return schedule.repo.content_hash;
  const proposal = schedule.proposal;
  if (proposal && proposal.content_hash && proposal.approved_hash !== proposal.content_hash) return proposal.content_hash;
  return null;
}

/**
 * The proposal card (#770) approves only the revision the person reviewed:
 * true when the waiting proposal's content moved on from that hash, so the
 * card must be read again before Approve works. The daemon refuses a stale
 * hash too; this keeps the phone from silently approving the new text.
 */
export function proposalChangedSinceReview(reviewedHash: string, schedule: Pick<ListedSchedule, "proposal">): boolean {
  const proposal = schedule.proposal;
  // No reviewed hash means this screen never reviewed the waiting content:
  // the proposal appeared, or gained its hash, after the screen opened.
  // That is unreviewed, not unchanged, so Approve stays blocked until the
  // latest is reviewed. A hashless proposal has nothing to approve yet.
  return !!proposal && !!proposal.content_hash && proposal.approved_hash !== proposal.content_hash && reviewedHash !== proposal.content_hash;
}

/** "Ran", "Failed", "Didn't start", "Skipped", "Starting": what one past run did. */
export function runOutcomeLabel(run: Pick<ScheduleRun, "outcome" | "thread_id" | "queued">): string {
  if (run.queued) return "Queued";
  switch (run.outcome) {
    case "succeeded":
      return "Ran";
    case "started":
      return "Started";
    case "starting":
      return "Starting";
    case "skipped":
      return "Skipped";
    case "failed":
      return run.thread_id ? "Failed" : "Didn’t start";
  }
}

export interface MoveCandidate {
  machineId: MachineId;
  name: string;
  offline: boolean;
  /** Keeps its own schedules, so it can take over the timer. */
  keeps: boolean;
  /** Stays reachable while the others sleep. */
  staysOn: boolean;
}

/**
 * When the keeper sleeps, the always-on machine to offer moving to: the first reachable one that
 * keeps schedules and stays on. No offer when the keeper already stays on.
 */
export function moveOfferTarget(
  holder: MachineId,
  keeperStaysOn: boolean,
  candidates: readonly MoveCandidate[],
): MoveCandidate | null {
  if (keeperStaysOn) return null;
  return candidates.find((c) => c.machineId !== holder && !c.offline && c.keeps && c.staysOn) ?? null;
}

/** One project as the editor needs it: its copies, one per machine. */
export interface EditorProject {
  key: string;
  name: string;
  instances: { machineId: MachineId; projectId: string }[];
}

/**
 * The same project's copy on another machine, so changing the computer keeps the project when it
 * can. Null when that machine has no copy.
 */
export function projectCopyOn(
  projects: readonly EditorProject[],
  projectId: string,
  machineId: MachineId,
): string | null {
  const project = projects.find((p) => p.instances.some((i) => i.projectId === projectId));
  return project?.instances.find((i) => i.machineId === machineId)?.projectId ?? null;
}

const ZONES = [
  "UTC",
  "Pacific/Auckland",
  "Australia/Sydney",
  "Asia/Tokyo",
  "Asia/Seoul",
  "Asia/Shanghai",
  "Asia/Singapore",
  "Asia/Jakarta",
  "Asia/Bangkok",
  "Asia/Kolkata",
  "Asia/Dubai",
  "Europe/Moscow",
  "Europe/Berlin",
  "Europe/Paris",
  "Europe/London",
  "Africa/Cairo",
  "Africa/Lagos",
  "America/Sao_Paulo",
  "America/New_York",
  "America/Toronto",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Anchorage",
  "Pacific/Honolulu",
];

/**
 * Time zones the picker offers: the schedule's own, the keeper's, and the phone's first (so none
 * is silently shifted), then the common ones. An empty zone means the keeper's own.
 */
export function zoneChoices(current: string, phoneZone: string, keeperZone = ""): string[] {
  const out: string[] = [];
  for (const zone of [current, keeperZone, phoneZone, ...ZONES]) if (zone && !out.includes(zone)) out.push(zone);
  return out;
}

/** The zone a draft's clock times are read in: its own, else the keeper's (empty follows the keeper). */
export function effectiveZone(draftZone: string, keeperZone: string): string {
  return draftZone || keeperZone;
}

/**
 * The Time zone row's value: the zone itself when known (the footer names whose it is, so the
 * row stays one line), else whose zone an empty draft follows.
 */
export function zoneRowValue(draftZone: string, keeperName: string, keeperZone: string): string {
  const zone = draftZone || keeperZone;
  return zone ? zoneLabel(zone) : `${keeperName || "Keeper"}'s zone`;
}

/** The picker's follow-the-keeper entry: whose zone, and which zone that is when known. */
export function followZoneLabel(keeperName: string, keeperZone: string): string {
  const whose = `${keeperName || "Keeper"}'s zone`;
  return keeperZone ? `${whose} (${zoneLabel(keeperZone)})` : whose;
}

/** The next three runs on one line: "Next runs: Tomorrow 9:00 AM · Fri 9:00 AM · Mon 9:00 AM". */
export function nextRunsLine(times: readonly string[], format: (iso: string) => string): string {
  return `Next runs: ${times.slice(0, 3).map(format).join(" · ")}`;
}

/**
 * Where it runs, which machine keeps the timer, and what happens if that machine is asleep,
 * in phone words (#732). The next run itself is the line above this one.
 */
export function keeperSummary(input: {
  machine: ScheduleDraft["machine"];
  missed: ScheduleDraft["missed"];
  runsOnName: string;
  keeperName: string;
}): string {
  const keeper = input.keeperName || "its computer";
  const asleep =
    input.missed === "skip"
      ? `If ${keeper} is asleep then, that run is skipped.`
      : `If ${keeper} is asleep then, it runs once when ${keeper} is back.`;
  if (input.machine.kind === "any") return `Runs on any computer that is online. ${keeper} keeps the timer. ${asleep}`;
  const runsOn = input.runsOnName || keeper;
  if (runsOn === keeper) return `Runs on ${keeper}, which also keeps the timer. ${asleep}`;
  return `Runs on ${runsOn}. ${keeper} keeps the timer. ${asleep}`;
}

const LINK_NAME_MAX = 120;
const LINK_PROMPT_MAX = 4000;
const LINK_CRON_MAX = 200;

/** Cap link text without splitting a character that straddles the cut. */
function capLinkText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const next = text.charCodeAt(max);
  const splits = last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splits ? max - 1 : max);
}

function linkTiming(value: unknown, now: Date): ScheduleTiming | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const timing = value as Record<string, unknown>;
  const clock = typeof timing.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(timing.time) ? timing.time : null;
  switch (timing.kind) {
    case "daily":
      return clock ? { kind: "daily", time: clock } : null;
    case "weekly": {
      if (!clock || !Array.isArray(timing.days)) return null;
      const days = [...new Set(timing.days.filter((d): d is number => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6))].sort(
        (a, b) => a - b,
      );
      return days.length ? { kind: "weekly", days, time: clock } : null;
    }
    case "every_hours": {
      if (!Number.isInteger(timing.hours) || (timing.hours as number) < 1 || (timing.hours as number) > 168) return null;
      const from = typeof timing.from === "string" && !Number.isNaN(new Date(timing.from).getTime()) ? timing.from : now.toISOString();
      return { kind: "every_hours", hours: timing.hours as number, from };
    }
    case "after_finish":
      return Number.isInteger(timing.minutes) && (timing.minutes as number) >= 1 && (timing.minutes as number) <= 10_080
        ? { kind: "after_finish", minutes: timing.minutes as number }
        : null;
    case "once":
      return typeof timing.at === "string" && !Number.isNaN(new Date(timing.at).getTime()) ? { kind: "once", at: timing.at } : null;
    case "cron": {
      const expr = typeof timing.expr === "string" ? timing.expr.trim() : "";
      return expr && expr.length <= LINK_CRON_MAX ? { kind: "cron", expr } : null;
    }
    default:
      return null;
  }
}

/**
 * A draft carried by a link (#732), sanitized field by field over the blank draft: only name,
 * prompt, timing, time zone, thread policy and missed-run policy can ride along, each only in
 * the right shape, name and prompt cleaned of invisible characters like a prompt link and
 * capped without splitting a character, timing validated. Computer, project, agent, model,
 * permissions and script stay the blank draft's, and enabled is never carried, so a link can
 * open a proposed draft but cannot arm it. Malformed input opens the blank editor, never an
 * error and never a partially armed schedule.
 */
export function linkDraft(raw: string | undefined, blank: ScheduleDraft, now = new Date()): ScheduleDraft {
  if (!raw) return blank;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return blank;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return blank;
  const link = parsed as Record<string, unknown>;
  const draft: ScheduleDraft = { ...blank, enabled: false };
  if (typeof link.name === "string")
    draft.name = capLinkText(cleanLinkPrompt(link.name).text.replace(/\s+/g, " ").trim(), LINK_NAME_MAX);
  if (typeof link.prompt === "string") draft.prompt = capLinkText(cleanLinkPrompt(link.prompt).text, LINK_PROMPT_MAX);
  const timing = linkTiming(link.timing, now);
  if (timing) {
    draft.timing = timing;
    draft.missed = missedDefault(choiceOf(timing));
  }
  if (typeof link.time_zone === "string" && validTimeZone(link.time_zone)) draft.time_zone = link.time_zone;
  if (link.thread_policy === "new_each" || link.thread_policy === "continue" || link.thread_policy === "fresh_session")
    draft.thread_policy = link.thread_policy;
  if (link.missed === "skip" || link.missed === "run_once") draft.missed = link.missed;
  return draft;
}

export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  supervised: "Supervised",
  "accept-edits": "Accept edits",
  auto: "Auto",
  "full-access": "Full access",
};

export const THREAD_POLICY_LABELS: Record<ScheduleDraft["thread_policy"], string> = {
  new_each: "Starts a new thread",
  continue: "Adds to one thread",
  fresh_session: "Adds to one thread, new session",
};

export const MISSED_LABELS: Record<ScheduleDraft["missed"], string> = {
  run_once: "Run once when possible",
  skip: "Skip that run",
};
