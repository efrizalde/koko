import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
registerHooks({ resolve(specifier, context, next) {
  const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
  if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts")) return { shortCircuit: true, url: url.href + ".ts" };
  return next(specifier, context);
} });

const { awakeLine, cleanupNote, clockLabel, groupByMachine, joinWords, mergeLists, runHistoryLine, scheduleRow, timingLine, timingShort, whenLabel, zoneLabel } = await import("../src/state/schedulesModel.ts");

const at9 = clockLabel("09:00");
const schedule = (patch = {}) => ({
  id: "s1",
  name: "Morning triage",
  prompt: "Triage new issues",
  project_id: "p1",
  provider: "claude",
  machine: { kind: "home" },
  timing: { kind: "weekly", days: [1, 2, 3, 4, 5], time: "09:00" },
  time_zone: "Asia/Jakarta",
  thread_policy: "new_each",
  missed: "run_once",
  enabled: true,
  next_run_at: "2026-12-16T02:00:00Z",
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  holder: "m-fedora",
  ...patch,
});

test("#200: day names are joined by hand, since Hermes has no Intl.ListFormat", () => {
  assert.equal(joinWords(["Monday"]), "Monday");
  assert.equal(joinWords(["Mon", "Fri"]), "Mon and Fri");
  assert.equal(joinWords(["Mon", "Wed", "Fri"]), "Mon, Wed, and Fri");
  const source = readFileSync(new URL("../src/state/schedulesModel.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /Intl\.ListFormat\(/);
});

test("#200: timings read in words, as on the desktop", () => {
  assert.equal(timingShort({ kind: "weekly", days: [5, 1, 2, 3, 4], time: "09:00" }), `Weekdays at ${at9}`);
  assert.equal(timingShort({ kind: "weekly", days: [1, 3, 5], time: "09:00" }), `Mon, Wed, and Fri at ${at9}`);
  assert.equal(timingShort({ kind: "weekly", days: [0, 6], time: "09:00" }), `Weekends at ${at9}`);
  assert.equal(timingShort({ kind: "daily", time: "09:00" }), `Every day at ${at9}`);
  assert.equal(timingShort({ kind: "every_hours", hours: 4, from: "00:00" }), "Every 4 hours");
  assert.equal(timingShort({ kind: "after_finish", minutes: 30 }), "30 min after it finishes");
  assert.equal(timingShort({ kind: "cron", expr: "0 9 * * 1-5" }), `Weekdays at ${at9}`);
  assert.equal(timingShort({ kind: "cron", expr: "*/5 * 1 * *" }), "Custom timing");
});

test("#200: a clock time names the schedule's time zone when it isn't the phone's", () => {
  assert.equal(timingLine(schedule(), "Asia/Jakarta"), `Weekdays at ${at9}`);
  assert.equal(timingLine(schedule(), "Europe/Berlin"), `Weekdays at ${at9} (Jakarta (GMT+7))`, "a zone reads as a place and offset, never the raw id");
  // A timing with no clock time has no zone to name.
  assert.equal(timingLine(schedule({ timing: { kind: "every_hours", hours: 2, from: "00:00" } }), "Europe/Berlin"), "Every 2 hours");
});

test("#200: each row says which machine must be awake", () => {
  assert.equal(awakeLine({ machine: { kind: "home" } }, "m-fedora", "fedora"), "Needs fedora awake");
  assert.equal(awakeLine({ machine: { kind: "fixed", machine_id: "m-fedora", name: "fedora" } }, "m-fedora", "fedora"), "Needs fedora awake");
  assert.equal(awakeLine({ machine: { kind: "fixed", machine_id: "m-mac", name: "mac" } }, "m-fedora", "fedora"), "Needs fedora and mac online");
  assert.equal(awakeLine({ machine: { kind: "any" } }, "m-fedora", "fedora"), "Needs fedora awake · runs on any computer");
});

test("#200: a live schedule offers pause and run now; a paused one offers resume", () => {
  const live = scheduleRow(schedule(), "fedora", "Asia/Jakarta", new Date("2026-12-15T10:00:00Z"));
  assert.equal(live.line.text, `Weekdays at ${at9}`);
  assert.match(live.detail, /^Next run .* · Needs fedora awake$/);
  assert.deepEqual([live.canPause, live.canResume, live.canRun, live.blocked], [true, false, true, undefined]);
  const paused = scheduleRow(schedule({ enabled: false, next_run_at: undefined }), "fedora", "Asia/Jakarta");
  assert.equal(paused.line.text, `Paused · Weekdays at ${at9}`);
  assert.equal(paused.detail, "Needs fedora awake");
  assert.deepEqual([paused.canPause, paused.canResume, paused.canRun], [false, true, true]);
  const failed = scheduleRow(schedule({ last_run: { id: "r", schedule_id: "s1", occurrences: 1, trigger: "timer", started_at: "2026-12-15T02:00:00Z", machine_name: "", outcome: "failed", thread_id: "t1" } }), "fedora", "Asia/Jakarta");
  assert.equal(failed.line.tone, "danger");
});

test("#460: a permission pause says so on the row, ahead of the failed run that caused it", () => {
  const failed = { id: "r", schedule_id: "s1", occurrences: 1, trigger: "timer", started_at: "2026-12-15T02:00:00Z", machine_name: "", outcome: "failed", thread_id: "t1" };
  const permission = scheduleRow(schedule({ enabled: false, next_run_at: undefined, last_run: failed, paused_reason: "Paused after two scheduled runs in a row needed permission nobody answered." }), "fedora", "Asia/Jakarta");
  assert.deepEqual(permission.line, { text: "Paused · needs permission", tone: "danger" });
  assert.deepEqual([permission.canResume, permission.canRun], [true, true]);
  const moved = scheduleRow(schedule({ enabled: false, next_run_at: undefined, last_run: failed, paused_reason: "The thread this schedule continues moved to fedora." }), "fedora", "Asia/Jakarta");
  assert.deepEqual(moved.line, { text: "Paused · its thread moved", tone: "muted" });
});

test("a late last run says when it was due and how late it ran", () => {
  const note = "Ran after sleep: due 2026-12-15 09:00 Asia/Jakarta, started 2026-12-15 12:00 Asia/Jakarta, 3 hours late.";
  const row = scheduleRow(schedule({ last_run: { id: "r", schedule_id: "s1", occurrences: 1, trigger: "catch_up", started_at: "2026-12-15T05:00:00Z", machine_name: "", outcome: "started", late_note: note, after_sleep: true } }), "fedora", "Asia/Jakarta", new Date("2026-12-15T10:00:00Z"));
  assert.ok(row.detail.endsWith(note), row.detail);
  const onTime = scheduleRow(schedule(), "fedora", "Asia/Jakarta", new Date("2026-12-15T10:00:00Z"));
  assert.doesNotMatch(onTime.detail, /late/);
  // The editor's past-runs history carries the same note, ahead of the outcome reason, so a
  // late run whose check failed shows both; an on-time run's line has no lateness in it.
  const now = new Date("2026-12-15T10:00:00Z");
  const history = runHistoryLine({ started_at: "2026-12-15T05:00:00Z", late_note: note, reason: "The check exited with code 3.", machine_name: "fedora" }, now);
  assert.ok(history.includes(note) && history.endsWith("The check exited with code 3."), history);
  assert.doesNotMatch(runHistoryLine({ started_at: "2026-12-15T05:00:00Z", machine_name: "fedora" }, now), /late/);
});

test("#200: an away machine's schedules are its last known copy and explain instead of failing", () => {
  const away = scheduleRow(schedule({ unavailable: true }), "fedora", "Asia/Jakarta");
  assert.equal(away.line.text, `fedora is offline · last known: Weekdays at ${at9}`);
  assert.equal(away.detail, "Needs fedora awake", "no next run is promised from a stale copy");
  assert.deepEqual([away.canPause, away.canResume, away.canRun], [false, false, false]);
  assert.match(away.blocked, /fedora is offline/);
});

test("a shared schedule waiting for approval says so and cannot run until approved", () => {
  const row = scheduleRow(schedule({ enabled: false, repo: { key: "triage", content_hash: "b", approved_hash: "a" } }), "fedora", "Asia/Jakarta");
  assert.equal(row.line.text, "Needs approval on fedora");
  assert.deepEqual([row.canResume, row.canRun], [false, false]);
  assert.match(row.blocked, /approve it first/);
});

test("#770: an agent proposal waiting for approval is marked and cannot run or pause", () => {
  const proposal = { thread_id: "t", proposed_at: "2026-12-15T00:00:00Z", revision: 1, content_hash: "c", approved_hash: null };
  const row = scheduleRow(schedule({ proposal }), "fedora", "Asia/Jakarta");
  assert.deepEqual(row.line, { text: "Needs your approval", tone: "danger" });
  assert.deepEqual([row.canPause, row.canResume, row.canRun], [false, false, false]);
  assert.match(row.blocked, /approve it first/);
  assert.doesNotMatch(row.detail, /Next run/);
  // Revised after an approval: still waiting, still no run actions.
  const revised = scheduleRow(schedule({ proposal: { ...proposal, revision: 2, approved_hash: "old" } }), "fedora", "Asia/Jakarta");
  assert.equal(revised.line.text, "Needs your approval");
  assert.deepEqual([revised.canPause, revised.canResume, revised.canRun], [false, false, false]);
  // A proposal with no content hash is still unapproved, never runnable.
  const hashless = scheduleRow(schedule({ proposal: { ...proposal, content_hash: "" } }), "fedora", "Asia/Jakarta");
  assert.equal(hashless.line.text, "Needs your approval");
  assert.deepEqual([hashless.canPause, hashless.canResume, hashless.canRun], [false, false, false]);
  // Offline, from the last known copy: still marked as waiting, never a normal
  // offline row, and still no run actions. The menu still names the review card.
  const offline = scheduleRow(schedule({ proposal, unavailable: true }), "fedora", "Asia/Jakarta");
  assert.deepEqual(offline.line, { text: "Needs your approval · fedora is offline", tone: "danger" });
  assert.deepEqual([offline.canPause, offline.canResume, offline.canRun], [false, false, false]);
  assert.match(offline.blocked, /fedora is offline/);
  assert.doesNotMatch(offline.detail, /Next run/);
  const list = readFileSync(new URL("../app/schedules.tsx", import.meta.url), "utf8");
  assert.match(list, /waitingProposal\(schedule\) \? "Review proposal" : schedule\.unavailable \? "View"/);
  // Approved for exactly this content: a normal row again.
  const approved = scheduleRow(schedule({ proposal: { ...proposal, approved_hash: "c" } }), "fedora", "Asia/Jakarta", new Date("2026-12-15T10:00:00Z"));
  assert.equal(approved.line.text, `Weekdays at ${at9}`);
  assert.deepEqual([approved.canPause, approved.canRun], [true, true]);
});

test("#200: the list groups by keeping machine; a group of only last-known rows is offline", () => {
  const rows = mergeLists({
    "m-fedora": { schedules: [schedule()], offline: false },
    "m-mac": { schedules: [schedule({ id: "s2", holder: undefined })], offline: true },
  });
  const groups = groupByMachine(rows, [{ machineId: "m-mac" }, { machineId: "m-fedora" }, { machineId: "m-empty" }]);
  assert.deepEqual(groups.map((g) => [g.machine.machineId, g.schedules.map((s) => s.id), g.offline]), [
    ["m-mac", ["s2"], true],
    ["m-fedora", ["s1"], false],
  ]);
  assert.equal(groups[0].schedules[0].holder, "m-mac");
});

test("#200: the Schedules screen is registered and reachable", () => {
  const layout = readFileSync(new URL("../app/_layout.tsx", import.meta.url), "utf8");
  const library = readFileSync(new URL("../app/library.tsx", import.meta.url), "utf8");
  const sidebar = readFileSync(new URL("../src/features/Sidebar.tsx", import.meta.url), "utf8");
  assert.match(layout, /name="schedules"/);
  assert.match(library, /router\.push\("\/schedules"\)/);
  assert.match(sidebar, /router\.navigate\("\/schedules"\)/);
});

const editor = await import("../src/state/scheduleEditorModel.ts");

test("#732: timing choices carry the time of day and the interval over", () => {
  const weekly = { kind: "weekly", days: [1, 3], time: "08:30" };
  assert.deepEqual(editor.timingForChoice("cron", weekly), { kind: "cron", expr: "30 8 * * 1-5" });
  assert.deepEqual(editor.timingForChoice("days", weekly), weekly);
  const once = editor.timingForChoice("once", weekly, new Date("2026-12-16T12:00:00"));
  assert.equal(editor.onceParts(once.at).time, "08:30");
  assert.deepEqual(editor.timingForChoice("after_finish", { kind: "every_hours", hours: 2, from: "x" }), { kind: "after_finish", minutes: 120 });
  assert.equal(editor.timingForChoice("hours", { kind: "after_finish", minutes: 90 }).hours, 2);
  assert.equal(editor.choiceOf({ kind: "daily", time: "09:00" }), "days");
  assert.equal(editor.missedDefault("days"), "skip");
  assert.equal(editor.missedDefault("after_finish"), "run_once");
});

test("#732: day chips keep at least one day, and every day is daily", () => {
  const one = { kind: "weekly", days: [2], time: "09:00" };
  assert.deepEqual(editor.toggleDay(one, 2), one, "the last day cannot be dropped");
  assert.deepEqual(editor.toggleDay(one, 4), { kind: "weekly", days: [2, 4], time: "09:00" });
  const six = { kind: "weekly", days: [0, 1, 2, 3, 4, 5], time: "09:00" };
  assert.deepEqual(editor.toggleDay(six, 6), { kind: "daily", time: "09:00" });
  assert.deepEqual(editor.toggleDay({ kind: "daily", time: "09:00" }, 0), { kind: "weekly", days: [1, 2, 3, 4, 5, 6], time: "09:00" });
});

test("#732: a past once time stays visible and is named, never rolled forward", () => {
  const past = editor.onceFromParts("2020-01-02", "09:00");
  assert.equal(editor.onceParts(past).date, "2020-01-02");
  assert.equal(editor.onceFromParts("2026-02-31", "09:00"), null);
  // 02:30 does not exist on the spring-forward day in New York; it must not
  // silently become 03:30.
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    assert.equal(editor.onceFromParts("2026-03-08", "02:30"), null);
    assert.equal(editor.onceParts(editor.onceFromParts("2026-03-08", "03:30")).time, "03:30");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
  const draft = { ...editor.newDraft({ projectId: "p1", provider: { kind: "claude-code", instance: "default" }, machine: { kind: "any" }, timeZone: "Asia/Jakarta" }), prompt: "Go", timing: { kind: "once", at: past } };
  assert.match(editor.validateDraft(draft, new Date("2026-12-16T00:00:00Z")), /has passed/);
  assert.equal(editor.previewState({ times: [] }, draft.timing, new Date("2026-12-16T00:00:00Z")).kind, "past");
  assert.equal(editor.previewState({ times: [], error: "Bad cron" }, { kind: "cron", expr: "x" }).message, "Bad cron");
  assert.deepEqual(editor.previewState({ times: ["2026-12-17T02:00:00Z"] }, { kind: "daily", time: "09:00" }).times, ["2026-12-17T02:00:00Z"]);
});

test("#732: dirty tracking and outside changes only follow an untouched form", () => {
  const base = editor.draftOfSchedule(schedule(), "fedora");
  assert.equal(base.machine.machine_id, "m-fedora", "home is named as its keeper");
  assert.equal(editor.isDirty(base, { ...base }), false);
  const edited = { ...base, prompt: "Changed here" };
  assert.equal(editor.isDirty(edited, base), true);
  const external = { ...base, enabled: false };
  const untouched = editor.followExternal(base, base, external);
  assert.deepEqual([untouched.followed, untouched.draft.enabled], [true, false]);
  const dirtyForm = editor.followExternal(edited, base, external);
  assert.deepEqual([dirtyForm.followed, dirtyForm.draft.prompt], [false, "Changed here"]);
});

test("#732: validation, approval hash, past runs and the always-on move offer", () => {
  const draft = editor.newDraft({ projectId: "", provider: { kind: "claude-code", instance: "default" }, machine: { kind: "any" }, timeZone: "Not/AZone" });
  assert.match(editor.validateDraft(draft), /Write what/);
  assert.match(editor.validateDraft({ ...draft, prompt: "Go" }), /Choose a project/);
  assert.match(editor.validateDraft({ ...draft, prompt: "Go", project_id: "p1" }), /not a time zone/);
  assert.equal(editor.approvalHash(schedule({ repo: { key: "k", content_hash: "b", approved_hash: "a" } })), "b");
  assert.equal(editor.approvalHash(schedule({ proposal: { thread_id: "t", proposed_at: "x", revision: 1, content_hash: "c", approved_hash: null } })), "c");
  assert.equal(editor.approvalHash(schedule()), null);
  // #770: the card approves only the reviewed revision; a revision that
  // lands while it is open must be reviewed again first.
  const waiting = schedule({ proposal: { thread_id: "t", proposed_at: "x", revision: 2, content_hash: "new", approved_hash: null } });
  assert.equal(editor.proposalChangedSinceReview("new", waiting), false);
  assert.equal(editor.proposalChangedSinceReview("old", waiting), true);
  assert.equal(editor.proposalChangedSinceReview("", waiting), true, "nothing reviewed yet is unreviewed, never approvable unseen");
  assert.equal(editor.proposalChangedSinceReview("", schedule({ proposal: { ...waiting.proposal, content_hash: "" } })), false, "a hashless proposal has nothing to approve yet");
  assert.equal(editor.proposalChangedSinceReview("", schedule({ proposal: { ...waiting.proposal, approved_hash: "new" } })), false, "approved content needs no review");
  assert.equal(editor.proposalChangedSinceReview("old", schedule()), false);
  assert.equal(editor.runOutcomeLabel({ outcome: "failed", thread_id: null }), "Didn’t start");
  assert.equal(editor.runOutcomeLabel({ outcome: "succeeded", thread_id: "t1" }), "Ran");
  const candidates = [
    { machineId: "m-fedora", name: "fedora", offline: false, keeps: true, staysOn: false },
    { machineId: "m-mac", name: "mac", offline: false, keeps: true, staysOn: true },
  ];
  assert.equal(editor.moveOfferTarget("m-fedora", false, candidates).machineId, "m-mac");
  assert.equal(editor.moveOfferTarget("m-fedora", true, candidates), null, "no offer when the keeper stays on");
  assert.equal(editor.moveOfferTarget("m-fedora", false, [{ ...candidates[1], offline: true }]), null);
});

test("#732: changing computer keeps the project copy, and zones keep current and phone first", () => {
  const projects = [{ key: "k", name: "koko", instances: [{ machineId: "m-fedora", projectId: "p1" }, { machineId: "m-mac", projectId: "p9" }] }];
  assert.equal(editor.projectCopyOn(projects, "p1", "m-mac"), "p9");
  assert.equal(editor.projectCopyOn(projects, "p1", "m-other"), null);
  assert.deepEqual(editor.zoneChoices("Europe/Berlin", "Asia/Jakarta").slice(0, 2), ["Europe/Berlin", "Asia/Jakarta"]);
  assert.deepEqual(editor.zoneChoices("", "Asia/Jakarta", "Europe/Berlin").slice(0, 2), ["Europe/Berlin", "Asia/Jakarta"], "the keeper's zone is offered before the phone's");
});

test("#732: an empty zone follows the keeper and the row names whose zone it is", () => {
  assert.equal(editor.effectiveZone("", "Europe/Berlin"), "Europe/Berlin");
  assert.equal(editor.effectiveZone("Asia/Jakarta", "Europe/Berlin"), "Asia/Jakarta");
  assert.match(editor.zoneRowValue("", "fedora", "Europe/Berlin"), /^Berlin \(GMT[+-]\d/, "the row stays one line and reads as a place; the footer names whose");
  assert.match(editor.followZoneLabel("fedora", "Europe/Berlin"), /^fedora's zone \(Berlin \(GMT/);
  assert.equal(editor.zoneRowValue("", "fedora", ""), "fedora's zone", "an away keeper is named even before its zone is known");
  assert.equal(editor.zoneRowValue("Asia/Jakarta", "fedora", "Europe/Berlin"), "Jakarta (GMT+7)");
  const screen = readFileSync(new URL("../app/schedule-edit.tsx", import.meta.url), "utf8");
  assert.match(screen, /timeZone: "",/, "a new draft follows the keeper, not the phone");
  assert.doesNotMatch(screen, /timeZone: PHONE_ZONE/);
  const state = readFileSync(new URL("../src/state/schedules.ts", import.meta.url), "utf8");
  assert.match(state, /result\.time_zone/, "the list result's keeper zone is kept");
  assert.match(state, /timeZone: m\.timeZone/, "presence zone reaches the editor before the list loads");
});

test("#732: the editor is registered, reachable, and saves only from a dirty bottom bar", () => {
  const layout = readFileSync(new URL("../app/_layout.tsx", import.meta.url), "utf8");
  const list = readFileSync(new URL("../app/schedules.tsx", import.meta.url), "utf8");
  const screen = readFileSync(new URL("../app/schedule-edit.tsx", import.meta.url), "utf8");
  const state = readFileSync(new URL("../src/state/schedules.ts", import.meta.url), "utf8");
  assert.match(layout, /name="schedule-edit"/);
  assert.match(list, /pathname: "\/schedule-edit"/);
  assert.match(list, /New schedule/);
  assert.match(screen, /disabled=\{!dirty \|\| readOnly \|\| saving\}/);
  assert.match(screen, /usePreventRemove\(dirty/);
  assert.match(screen, /This schedule was deleted/);
  assert.match(screen, /Keep its sessions/);
  assert.match(screen, /Archive its sessions/);
  assert.match(screen, /Delete its sessions/);
  assert.match(state, /sessions: ScheduleSessionsOnDelete = "keep"/, "keep stays the default choice");
  assert.match(screen, /draft\.timing\.kind === "cron" \? 350 : 0/, "cron preview debounces");
  for (const method of ["schedules.create", "schedules.update", "schedules.delete", "schedules.move", "schedules.approve", "schedules.preview", "schedules.get"])
    assert.match(state, new RegExp(method.replace(".", "\\.")), method);
});

const { applyScheduleChange, failedReason, rollbackEnabled } = await import("../src/state/schedulesModel.ts");

test("a live change upserts and deletes in the keeper's list only", () => {
  const lists = {
    "m-fedora": { schedules: [schedule()], offline: true },
    "m-mac": { schedules: [schedule({ id: "s2" })], offline: false },
  };
  const paused = applyScheduleChange(lists, "m-fedora", { schedule: schedule({ enabled: false }) });
  assert.equal(paused["m-fedora"].schedules[0].enabled, false);
  assert.equal(paused["m-fedora"].offline, false, "a machine sending changes is back");
  assert.equal(paused["m-mac"].schedules[0].enabled, true, "the other machine is untouched");
  const created = applyScheduleChange(paused, "m-fedora", { schedule: schedule({ id: "s3", name: "New" }) });
  assert.deepEqual(created["m-fedora"].schedules.map((s) => s.id), ["s1", "s3"]);
  const deleted = applyScheduleChange(created, "m-fedora", { deleted_id: "s1" });
  assert.deepEqual(deleted["m-fedora"].schedules.map((s) => s.id), ["s3"]);
  assert.equal(lists["m-fedora"].schedules[0].enabled, true, "the input lists are not mutated");
});

test("an optimistic pause rolls back only the enabled flag", () => {
  const lists = { "m-fedora": { schedules: [schedule({ enabled: false, name: "Renamed meanwhile" })], offline: false } };
  const back = rollbackEnabled(lists, "m-fedora", "s1", false, true);
  assert.equal(back["m-fedora"].schedules[0].enabled, true);
  assert.equal(back["m-fedora"].schedules[0].name, "Renamed meanwhile", "a live change meanwhile stands");
  const already = { "m-fedora": { schedules: [schedule({ enabled: true })], offline: false } };
  assert.equal(rollbackEnabled(already, "m-fedora", "s1", false, true)["m-fedora"].schedules[0].enabled, true, "a row no longer optimistic is left alone");
});

test("a failed row names the recorded reason and badges unseen failures", () => {
  const run = { id: "r", schedule_id: "s1", occurrences: 1, trigger: "timer", started_at: "2026-12-15T02:00:00Z", machine_name: "", outcome: "failed", thread_id: null, reason: "The project folder is gone.\nCheck the path." };
  const row = scheduleRow(schedule({ last_run: run, unseen_failed_runs: 2 }), "fedora", "Asia/Jakarta");
  assert.equal(row.line.text, "Last run didn’t start: The project folder is gone. Check the path.");
  assert.equal(row.line.tone, "danger");
  assert.equal(row.unseenFailed, 2);
  assert.equal(failedReason(schedule({ last_run: { ...run, outcome: "started" } })), "");
  // A long reason is cut on a grapheme boundary, never half an emoji.
  const long = (reason) => failedReason(schedule({ last_run: { ...run, reason } }));
  assert.equal(long(`${"a".repeat(118)}\u{1F600}bbbbb`), `${"a".repeat(118)}\u{1F600}\u2026`);
  assert.equal(long(`${"a".repeat(119)}\u{1F600}b`), `${"a".repeat(119)}\u2026`);
  assert.equal(long(`${"a".repeat(118)}e\u0301bbbbb`), `${"a".repeat(118)}e\u0301\u2026`);
  assert.equal(scheduleRow(schedule(), "fedora", "Asia/Jakarta").unseenFailed, 0);
});

test("a sent-but-unanswered run-now reads as outcome unknown and refreshes, never a plain failure (#497)", () => {
  const state = readFileSync(new URL("../src/state/schedules.ts", import.meta.url), "utf8");
  assert.match(state, /isOutcomeUnknown\(error\)\) void loadSchedules\(\)/, "the list refreshes on an unknown outcome");
  for (const screen of ["../app/schedules.tsx", "../app/schedule-edit.tsx"]) {
    const source = readFileSync(new URL(screen, import.meta.url), "utf8");
    assert.match(source, /outcome unknown/, screen);
    assert.match(source, /outcome === "starting"/, `${screen} names an accepted run as starting`);
  }
});

test("#301: starter templates prefill the mobile editor unsaved and save like any schedule", async () => {
  const { SCHEDULE_TEMPLATES, scheduleTemplate } = await import("../../../packages/koko-client/src/scheduleTemplates.ts");
  assert.deepEqual(SCHEDULE_TEMPLATES.map((t) => t.name), ["Nightly test self-healing", "PR gatekeeper", "Dependency watch"]);
  for (const template of SCHEDULE_TEMPLATES) {
    assert.equal(scheduleTemplate(template.id), template);
    assert.match(template.prompt.toLowerCase(), /do not merge/, "templates stay generic and safe");
    const blank = editor.newDraft({ projectId: "p1", provider: { kind: "claude-code", instance: "default" }, machine: { kind: "any" }, timeZone: "" });
    const draft = editor.applyTemplate(blank, template);
    assert.equal(draft.name, template.name);
    assert.equal(draft.prompt, template.prompt);
    assert.deepEqual(draft.timing, template.timing);
    assert.equal(draft.project_id, "p1", "computer, project and agent come from the blank draft");
    assert.equal(editor.isDirty(draft, blank), true, "prefilled is unsaved: Create works as-is, leaving asks first");
    assert.equal(editor.validateDraft(draft), null, "a template saves like any schedule");
  }
  assert.equal(scheduleTemplate("nope"), undefined, "an unknown template opens blank");
  assert.equal(scheduleTemplate(undefined), undefined);
  const list = readFileSync(new URL("../app/schedules.tsx", import.meta.url), "utf8");
  assert.match(list, /Start from an example/);
  assert.match(list, /params: \{ template: template\.id \}/, "an example opens the editor, creating nothing");
  const screen = readFileSync(new URL("../app/schedule-edit.tsx", import.meta.url), "utf8");
  assert.match(screen, /applyTemplate\(initial\(\), template\)/);
  assert.match(screen, /useState<ScheduleDraft>\(initial\);/, "the baseline is blank, so a template starts dirty and unsaved");
});

test("#732: zones read as a place and offset, next runs collapse, and the summary names keeper and sleep", () => {
  assert.equal(zoneLabel("Asia/Jakarta", new Date("2026-12-19T00:00:00Z")), "Jakarta (GMT+7)");
  assert.equal(zoneLabel("Europe/Berlin", new Date("2026-01-15T00:00:00Z")), "Berlin (GMT+1)");
  assert.equal(zoneLabel("Europe/Berlin", new Date("2026-07-15T00:00:00Z")), "Berlin (GMT+2)", "the offset follows daylight saving");
  assert.equal(zoneLabel("Asia/Kolkata", new Date("2026-12-19T00:00:00Z")), "Kolkata (GMT+5:30)");
  assert.equal(zoneLabel("UTC"), "UTC");
  assert.equal(zoneLabel("Not/AZone"), "Not/AZone", "a bad stored value stays visible");
  assert.equal(editor.nextRunsLine(["a", "b", "c", "d"], (x) => x.toUpperCase()), "Next runs: A · B · C");
  const base = { missed: "skip", runsOnName: "fedora", keeperName: "fedora" };
  assert.equal(
    editor.keeperSummary({ ...base, machine: { kind: "fixed", machine_id: "m-fedora", name: "fedora" } }),
    "Runs on fedora, which also keeps the timer. If fedora is asleep then, that run is skipped.",
  );
  assert.equal(
    editor.keeperSummary({ ...base, missed: "run_once", runsOnName: "mac", machine: { kind: "fixed", machine_id: "m-mac", name: "mac" } }),
    "Runs on mac. fedora keeps the timer. If fedora is asleep then, it runs once when fedora is back.",
  );
  assert.match(editor.keeperSummary({ ...base, machine: { kind: "any" } }), /^Runs on any computer that is online\. fedora keeps the timer\./);
  const screen = readFileSync(new URL("../app/schedule-edit.tsx", import.meta.url), "utf8");
  assert.match(screen, /nextRunsLine\(previewNow\.times, whenLabel\)/, "the next three runs are one line");
  assert.doesNotMatch(screen, /previewNow\.times\.slice\(0, 3\)\.map/, "no three-line preview list");
  assert.match(screen, /keeperSummary\(\{/, "the summary sits with the preview");
  assert.doesNotMatch(screen, /title: zone,/, "the zone picker never shows a raw zone id");
});

test("#732: a link draft is sanitized field by field and can never arm itself", () => {
  const blank = editor.newDraft({ projectId: "p1", provider: { kind: "claude-code", instance: "default" }, machine: { kind: "fixed", machine_id: "m-fedora", name: "fedora" }, timeZone: "" });
  const raw = JSON.stringify({
    name: "  Nightly   check  " + "x".repeat(200),
    prompt: "Run the tests".padEnd(5000, "."),
    timing: { kind: "weekly", days: [5, 1, 1, 9, "2"], time: "08:30" },
    time_zone: "Europe/Berlin",
    thread_policy: "continue",
    missed: "run_once",
    enabled: true,
    permission_mode: "full-access",
    machine: { kind: "any" },
    project_id: "other",
    provider: { kind: "codex", instance: "x" },
    script: "rm -rf /",
    unknown_field: true,
  });
  const draft = editor.linkDraft(raw, blank, new Date("2026-12-19T00:00:00Z"));
  assert.equal(draft.enabled, false, "enabled is never carried");
  assert.equal(draft.name.length, 120, "the name is capped");
  assert.equal(draft.prompt.length, 4000, "the prompt is capped");
  assert.deepEqual(draft.timing, { kind: "weekly", days: [1, 5], time: "08:30" }, "timing is validated and cleaned");
  assert.equal(draft.time_zone, "Europe/Berlin");
  assert.equal(draft.thread_policy, "continue");
  assert.equal(draft.missed, "run_once");
  assert.equal(draft.permission_mode, blank.permission_mode, "permissions never ride a link");
  assert.deepEqual(draft.machine, blank.machine, "the computer never rides a link");
  assert.equal(draft.project_id, "p1");
  assert.deepEqual(draft.provider, blank.provider);
  assert.equal(draft.script, null, "a script never rides a link");
  assert.equal(editor.isDirty(draft, blank), true, "a link draft opens unsaved");
  // Bad fields drop alone; the rest still opens.
  const partial = editor.linkDraft(JSON.stringify({ prompt: "Go", timing: { kind: "weekly", days: [], time: "25:00" }, time_zone: "Not/AZone", thread_policy: "nope", enabled: true }), blank);
  assert.equal(partial.prompt, "Go");
  assert.deepEqual(partial.timing, blank.timing, "an invalid timing falls back to the blank one");
  assert.equal(partial.time_zone, "");
  assert.equal(partial.thread_policy, blank.thread_policy);
  assert.equal(partial.enabled, false);
  // Intervals count from now when the link gives no anchor.
  const interval = editor.linkDraft(JSON.stringify({ prompt: "Go", timing: { kind: "every_hours", hours: 4 } }), blank, new Date("2026-12-19T10:00:00Z"));
  assert.deepEqual(interval.timing, { kind: "every_hours", hours: 4, from: "2026-12-19T10:00:00.000Z" });
  // Invisible and bidi characters hide in link text like in a prompt link;
  // they never reach the draft a person reviews. A character straddling a
  // cap drops whole instead of leaving a lone surrogate half.
  const hidden = editor.linkDraft(JSON.stringify({
    name: "Check\u202Eevil\u200B",
    prompt: "Run\u200B tests\u{E0041} " + ".".repeat(3989) + "\u{1F600}tail",
    timing: { kind: "cron", expr: "  30 9 * * 1-5  " },
  }), blank);
  assert.equal(hidden.name, "Checkevil");
  assert.equal(hidden.prompt.startsWith("Run tests "), true);
  assert.equal(/[\u200B\u202E\u{E0041}]/u.test(hidden.prompt), false);
  assert.equal(hidden.prompt.length, 3999, "the straddling character drops whole");
  assert.equal(encodeURIComponent(hidden.prompt).length > 0, true);
  assert.deepEqual(hidden.timing, { kind: "cron", expr: "30 9 * * 1-5" });
  // Malformed input opens the blank editor, never an error.
  for (const bad of ["not json", "[]", "42", '"text"', "null"]) assert.equal(editor.linkDraft(bad, blank), blank, bad);
  assert.equal(editor.linkDraft(undefined, blank), blank);
  const screen = readFileSync(new URL("../app/schedule-edit.tsx", import.meta.url), "utf8");
  assert.match(screen, /draft: linkDraftRaw/, "the editor reads the link draft param");
  assert.match(screen, /linkDraft\(linkDraftRaw, initial\(\)\)/, "it opens over the blank draft");
  assert.match(screen, /useState<ScheduleDraft>\(initial\);/, "the baseline stays blank, so a link draft starts dirty and unsaved");
});

test("#1546: a failed past runs reload clears the hidden runs note", () => {
  const screen = readFileSync(new URL("../app/schedule-edit.tsx", import.meta.url), "utf8");
  assert.match(screen, /\.catch\(\(\) => \{\s*if \(live\) \{ setRuns\(\[\]\); setOlderRunsExist\(false\); \}/, "the empty state never keeps a stale hidden count");
  assert.match(screen, /<SectionFooter>\{`Showing the \$\{runs\.length\} most recent runs\.`\}<\/SectionFooter>/, "the note uses the shared footer, aligned with the section header");
});

test("#1523: a finished one-time schedule lists after the live ones and says when it is removed", () => {
  const once = { timing: { kind: "once", at: "2026-12-01T02:00:00Z" }, next_run_at: undefined };
  const expiring = schedule({ ...once, id: "done", created_at: "2026-12-10T00:00:00Z", cleanup_at: "2026-12-17T02:00:00Z" });
  const older = schedule({ id: "older", created_at: "2026-12-01T00:00:00Z" });
  const newer = schedule({ id: "newer", created_at: "2026-12-05T00:00:00Z" });
  const [group] = groupByMachine([expiring, older, newer], [{ machineId: "m-fedora" }]);
  assert.deepEqual(group.schedules.map((s) => s.id), ["newer", "older", "done"], "newest first, the finished one last even though it is newest");
  const row = scheduleRow(expiring, "fedora", "Asia/Jakarta");
  assert.ok(row.line.text.startsWith("Done · removed "), row.line.text);
  assert.match(cleanupNote(expiring), /Its threads and files are kept\.$/);
  // An older daemon sends no date: the row reads as before, and the page says nothing about removal.
  const plain = schedule({ ...once, id: "plain" });
  assert.equal(scheduleRow(plain, "fedora", "Asia/Jakarta").line.text, "Done");
  assert.equal(cleanupNote(plain), null);
});

test("an unreadable stored date or time reads as absent, never throws", () => {
  // Cached schedule lists restore without item checks, so one damaged
  // record must not take the whole list down with it.
  assert.equal(clockLabel("09:00"), at9);
  assert.equal(clockLabel("garbage"), "garbage", "shown as written, like an unknown zone");
  assert.equal(clockLabel("25:99"), "25:99", "never rolled over into a real-looking time");
  assert.equal(timingShort({ kind: "once", at: "garbage" }), "Once");
  assert.equal(timingShort({ kind: "weekly", days: [7], time: "09:00" }), "Custom timing");
  assert.equal(timingShort({ kind: "weekly", days: [1, 7], time: "09:00" }), `Mondays at ${at9}`, "the readable day still reads");
  assert.equal(timingShort({ kind: "every_hours", hours: Number.NaN, from: "00:00" }), "Custom timing");
  assert.equal(timingShort({ kind: "after_finish", minutes: -5 }), "Custom timing");
  assert.equal(whenLabel("garbage"), "");
  assert.equal(cleanupNote({ cleanup_at: "garbage" }), null);
  assert.equal(runHistoryLine({ started_at: "garbage", machine_name: "fedora" }), "fedora");
  const row = scheduleRow(schedule({ next_run_at: "garbage" }), "fedora", "Asia/Jakarta");
  assert.equal(row.line.text, `Weekdays at ${at9}`);
  assert.equal(row.detail, "Needs fedora awake", "no Next run line for an unreadable date");
  const done = scheduleRow(
    schedule({ timing: { kind: "once", at: "2026-12-01T02:00:00Z" }, next_run_at: undefined, cleanup_at: "garbage" }),
    "fedora",
    "Asia/Jakarta",
  );
  assert.equal(done.line.text, "Done");
});
