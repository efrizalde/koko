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

const { awakeLine, clockLabel, groupByMachine, joinWords, mergeLists, scheduleRow, timingLine, timingShort } = await import("../src/state/schedulesModel.ts");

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
  assert.equal(timingLine(schedule(), "Europe/Berlin"), `Weekdays at ${at9} (Asia/Jakarta)`);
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

test("a late last run says when it was due and how late it ran", () => {
  const note = "Ran after sleep: due 2026-12-15 09:00 Asia/Jakarta, started 2026-12-15 12:00 Asia/Jakarta, 3 hours late.";
  const row = scheduleRow(schedule({ last_run: { id: "r", schedule_id: "s1", occurrences: 1, trigger: "catch_up", started_at: "2026-12-15T05:00:00Z", machine_name: "", outcome: "started", late_note: note, after_sleep: true } }), "fedora", "Asia/Jakarta", new Date("2026-12-15T10:00:00Z"));
  assert.ok(row.detail.endsWith(note), row.detail);
  const onTime = scheduleRow(schedule(), "fedora", "Asia/Jakarta", new Date("2026-12-15T10:00:00Z"));
  assert.doesNotMatch(onTime.detail, /late/);
});

test("#200: an away machine's schedules are its last known copy and explain instead of failing", () => {
  const away = scheduleRow(schedule({ unavailable: true }), "fedora", "Asia/Jakarta");
  assert.equal(away.line.text, `fedora is offline · last known: Weekdays at ${at9}`);
  assert.equal(away.detail, "Needs fedora awake", "no next run is promised from a stale copy");
  assert.deepEqual([away.canPause, away.canResume, away.canRun], [false, false, false]);
  assert.match(away.blocked, /fedora is offline/);
});

test("#200: a shared schedule waiting for approval says so and leaves approval to the computer", () => {
  const row = scheduleRow(schedule({ enabled: false, repo: { key: "triage", content_hash: "b", approved_hash: "a" } }), "fedora", "Asia/Jakarta");
  assert.equal(row.line.text, "Needs approval on fedora");
  assert.deepEqual([row.canResume, row.canRun], [false, false]);
  assert.match(row.blocked, /approve it on fedora/);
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
