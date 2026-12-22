import assert from "node:assert/strict";
import test from "node:test";
import {
  ACTIVITY_SECTIONS,
  activitySections,
  homeActivityOrder,
  activitySettlementKey,
  rememberedActivitySections,
} from "../src/state/activitySections.ts";

const NOW = Date.parse("2026-10-24T12:00:00Z");
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60000).toISOString();
const project = (id, space_id = "s1") => ({ id, name: id, space_id });
const thread = (id, extra = {}) => ({
  id,
  project_id: "p1",
  title: id,
  provider: { kind: "claude-code", instance: "default" },
  permission_mode: "supervised",
  status: "idle",
  cwd: "/",
  pinned: false,
  created_at: at(100),
  updated_at: at(10),
  last_seq: 1,
  stats: {},
  capabilities: {},
  ...extra,
});
const summary = (thread_id, extra = {}) => ({
  thread_id,
  state: null,
  active_agents: 0,
  active_processes: 0,
  active_monitors: 0,
  active_children: 0,
  ...extra,
});
const child = (id, parent, extra = {}) =>
  thread(id, {
    parent_thread_id: parent,
    delegation: { status: "running", role: "implementation", task_id: id, started_at: at(3) },
    ...extra,
  });
const base = (extra = {}) => ({
  threads: [],
  projects: [project("p1"), project("p2", "s2")],
  spaceId: "s1",
  now: NOW,
  ...extra,
});
const ids = (result, section) => result.sections[section].entries.map((entry) => entry.thread.id);

test("scopes cross-project activity to the active space, machine and live threads", () => {
  const result = activitySections(
    base({
      machineId: "m1",
      machineOf: (t) => t.machineId,
      threads: [
        thread("active", { machineId: "m1" }),
        thread("other-space", { project_id: "p2", machineId: "m1" }),
        thread("free", { project_id: "00000000-0000-0000-0000-000000000001", machineId: "m1" }),
        thread("unknown-project", { project_id: "missing", machineId: "m1" }),
        thread("archived", { status: "archived", machineId: "m1" }),
        thread("same-id", { machineId: "m1", title: "mine" }),
        thread("same-id", { machineId: "m2", title: "theirs" }),
      ],
    }),
  );
  assert.deepEqual(ids(result, "active"), ["active", "free", "same-id"]);
  assert.equal(result.sections.active.entries.find((entry) => entry.thread.id === "same-id").thread.title, "mine");

  // Without a space or machine filter every live project and machine shows.
  const all = activitySections(
    base({ spaceId: null, machineOf: (t) => t.machineId, threads: [
      thread("p1", { machineId: "m1" }),
      thread("p2", { project_id: "p2", machineId: "m2" }),
      thread("free", { project_id: "00000000-0000-0000-0000-000000000001", machineId: "m2" }),
    ] }),
  );
  assert.deepEqual(ids(all, "active"), ["p1", "p2", "free"]);
});

test("classifies Pinned, Active, Working, Snoozed and Settled with desktop precedence", () => {
  const blockers = {
    "snoozed-ask": { own: "approval" },
    "snoozed-pending": { own: "question" },
  };
  const result = activitySections(
    base({
      signals: { now: NOW, pending: blockers },
      activity: [
        summary("summary-working", { state: "working", active_agents: 1 }),
        summary("summary-monitoring", { active_processes: 1 }),
        summary("child-busy", { active_children: 1 }),
        summary("summary-blocked", { pending_request: "question" }),
        summary("summary-child-blocked", { pending_child_request: "approval" }),
        summary("failed-busy", { state: "working" }),
      ],
      children: {
        child: child("child", "parent-busy"),
        failedChild: child("failedChild", "failed-busy"),
      },
      threads: [
        thread("pin-idle", { pinned: true }),
        thread("pin-blocked", { pinned: true, status: "awaiting-approval" }),
        thread("pin-running", { pinned: true, status: "running" }),
        thread("blocked-own", { status: "awaiting-approval" }),
        thread("summary-blocked"),
        thread("summary-child-blocked"),
        thread("failed-busy", { status: "failed" }),
        thread("running", { status: "running" }),
        thread("summary-working"),
        thread("summary-monitoring"),
        thread("child-busy"),
        thread("parent-busy"),
        thread("snoozed-running", { status: "running", snoozed_indefinitely: true }),
        thread("snoozed-pinned", { pinned: true, snoozed_indefinitely: true }),
        thread("snoozed-ask", { status: "awaiting-approval", snoozed_indefinitely: true }),
        thread("snoozed-pending", { snoozed_indefinitely: true }),
        thread("old", { older_at: at(60), updated_at: at(60) }),
        thread("plain"),
      ],
    }),
  );
  assert.deepEqual(ids(result, "pinned"), ["pin-idle", "pin-blocked", "pin-running"]);
  assert.deepEqual(ids(result, "active"), [
    "blocked-own",
    "summary-blocked",
    "summary-child-blocked",
    "failed-busy",
    "snoozed-ask",
    "snoozed-pending",
    "plain",
  ]);
  assert.deepEqual(ids(result, "working"), [
    "running",
    "summary-working",
    "summary-monitoring",
    "child-busy",
    "parent-busy",
  ]);
  assert.deepEqual(ids(result, "snoozed"), ["snoozed-running", "snoozed-pinned"]);
  assert.deepEqual(ids(result, "settled"), ["old"]);
  assert.equal(result.total, 18);
  assert.deepEqual(ACTIVITY_SECTIONS, ["pinned", "active", "working", "snoozed", "settled"]);
});

test("preserves unread, manual-unread, mentions, dismissals, coordinator and manual settle signals", () => {
  const result = activitySections(
    base({
      now: NOW,
      signals: {
        now: NOW,
        unread: { "unread-old": true, "manual-old": true, "manual-unread": true },
        manualUnread: { "manual-unread": true },
        mentions: {
          "mentioned-old": "2026-10-24T11:30:00Z",
          "mentioned-snoozed": "2026-10-24T11:00:00Z",
          "mentioned-newer": "2026-10-24T11:45:00Z",
        },
        attentionDismissals: { "dismissed-failed": 1 },
        pending: { "pending-old": { own: "approval" } },
      },
      threads: [
        thread("unread-old", { older_at: at(60), updated_at: at(60) }),
        thread("manual-old", { older_at: at(60), updated_at: at(60) }),
        thread("mentioned-old", { older_at: at(60), updated_at: at(60) }),
        thread("mentioned-snoozed", { snoozed_indefinitely: true }),
        thread("mentioned-newer"),
        thread("plain"),
        thread("dismissed-failed", { status: "failed", older_at: at(60), updated_at: at(60), last_seq: 1 }),
        thread("stale-failed", { status: "failed", older_at: at(60), updated_at: at(300) }),
        thread("pending-old", { older_at: at(60), updated_at: at(60) }),
        thread("coordinator", { coordinator_project_id: "p1", older_at: at(60), updated_at: at(60) }),
        thread("pinned-old", { pinned: true, older_at: at(60), updated_at: at(60) }),
        thread("keep-old", { keep_out_of_older: true, older_at: at(60), updated_at: at(60) }),
        thread("manual-unread", { last_seq: 1, updated_at: at(60) }),
      ],
      settled: {
        "manual-unread": { seq: 1, at: NOW - 1000 },
      },
    }),
  );
  // Unread, mentioned, pending and coordinator threads stay out of every fold.
  const active = ids(result, "active");
  assert.ok(active.includes("unread-old"));
  assert.ok(active.includes("manual-old"));
  assert.ok(active.includes("pending-old"));
  assert.ok(active.includes("coordinator"));
  assert.ok(active.includes("keep-old"));
  assert.ok(active.includes("manual-unread"));
  // Newest unseen mention leads Active, then the older mentions, then plain threads.
  assert.deepEqual(active.slice(0, 4), ["mentioned-newer", "mentioned-old", "mentioned-snoozed", "unread-old"]);
  assert.equal(ids(result, "snoozed").includes("mentioned-snoozed"), false);
  // Dismissed and expired failures settle; a pinned older thread stays pinned.
  assert.deepEqual(ids(result, "settled"), ["dismissed-failed", "stale-failed"]);
  assert.deepEqual(ids(result, "pinned"), ["pinned-old"]);
  // Manual settle marks follow the machine and revision; unread blocks the manual fold.
  const remote = activitySections(
    base({
      now: NOW,
      threads: [
        thread("local", { machineId: "remote", last_seq: 1, updated_at: at(60) }),
        thread("reopened", { machineId: "remote", last_seq: 2, updated_at: at(60) }),
        thread("unread-manual", { machineId: "remote", last_seq: 1, updated_at: at(60) }),
      ],
      settled: {
        "remote:local": { seq: 1, at: NOW - 1000 },
        "remote:reopened": { seq: 1, at: NOW - 1000 },
        "remote:unread-manual": { seq: 1, at: NOW - 1000 },
      },
      signals: { now: NOW, unread: { "unread-manual": true } },
    }),
  );
  assert.deepEqual(ids(remote, "settled"), ["local"]);
  assert.equal(remote.sections.settled.entries[0].settle, "reopen");
  assert.equal(activitySettlementKey(remote.sections.settled.entries[0].thread), "remote:local");

  // The bell/attention filter disables manual settled marks (as on desktop).
  const filtered = activitySections(
    base({
      now: NOW,
      attentionFilter: true,
      threads: [thread("local", { last_seq: 1 })],
      settled: { local: { seq: 1, at: NOW } },
    }),
  );
  assert.deepEqual(ids(filtered, "active"), ["local"]);
});

test("orders Active mentions, Snoozed wakes and Settled time; exposes open defaults and omitted pages", () => {
  const result = activitySections(
    base({
      collapsed: { pinned: true, settled: false },
      omitted: { p1: 4, p2: 9, "00000000-0000-0000-0000-000000000001": 1 },
      threads: [
        thread("later", { snoozed_until: "2026-10-24T15:00:00Z" }),
        thread("sooner", { snoozed_until: "2026-10-24T13:00:00Z" }),
        thread("forever", { snoozed_indefinitely: true }),
        thread("settled-old", { older_at: at(120) }),
        thread("settled-new", { older_at: at(5) }),
        thread("pin", { pinned: true }),
      ],
    }),
  );
  assert.deepEqual(ids(result, "snoozed"), ["sooner", "later", "forever"]);
  assert.deepEqual(ids(result, "settled"), ["settled-new", "settled-old"]);
  assert.equal(result.sections.pinned.open, false);
  assert.equal(result.sections.active.open, true);
  assert.equal(result.sections.working.open, true);
  assert.equal(result.sections.snoozed.open, true);
  assert.equal(result.sections.settled.open, true);
  // Omitted settled threads from another space are ignored; free chat and p1 count.
  assert.equal(result.sections.settled.omitted, 5);
  assert.equal(result.sections.settled.count, 7);
  assert.deepEqual(result.sections.settled.omittedByProject, [
    { projectId: "p1", projectName: "p1", count: 4 },
    { projectId: "00000000-0000-0000-0000-000000000001", projectName: "Free chat", count: 1 },
  ]);

  const closed = activitySections(base({ threads: [thread("done", { older_at: at(5) })] }));
  assert.equal(closed.sections.settled.open, false);
  assert.equal(rememberedActivitySections({ active: true, settled: false }).settled, undefined);
  assert.equal(rememberedActivitySections({ active: true }).active, true);
});

test("offers settle/reopen only where desktop Activity allows it", () => {
  const result = activitySections(
    base({
      signals: { now: NOW, pending: { pending: { own: "approval" } }, mentions: { mentioned: "2026-10-24T11:00:00Z" } },
      children: { child: child("child", "parent") },
      threads: [
        thread("active"),
        thread("pinned", { pinned: true }),
        thread("snoozed", { snoozed_indefinitely: true }),
        thread("running", { status: "running" }),
        thread("pending"),
        thread("mentioned"),
        thread("parent"),
        thread("settled", { older_at: at(10) }),
      ],
      collapsed: { settled: false },
    }),
  );
  const entry = (id) =>
    ACTIVITY_SECTIONS.flatMap((section) => result.sections[section].entries).find((item) => item.thread.id === id);
  assert.equal(entry("active").settle, "settle");
  assert.equal(entry("pinned").settle, "settle");
  assert.equal(entry("snoozed").settle, undefined);
  assert.equal(entry("running").settle, undefined);
  assert.equal(entry("pending").settle, undefined);
  assert.equal(entry("mentioned").settle, undefined);
  assert.equal(entry("parent").settle, undefined);
  assert.equal(entry("settled").settle, "reopen");
});

test("attaches visible children to their machine root, marks busy parents Working and nests rows", () => {
  const result = activitySections(
    base({
      now: NOW,
      selectedId: null,
      children: {
        running: child("running", "parent"),
        recent: thread("recent", {
          parent_thread_id: "recent-parent",
          delegation: { status: "completed", role: "research", task_id: "recent", started_at: at(10), completed_at: new Date(NOW - 400).toISOString() },
        }),
        stale: thread("stale", {
          parent_thread_id: "stale-parent",
          delegation: { status: "completed", role: "research", task_id: "stale", started_at: at(20), completed_at: new Date(NOW - 5000).toISOString() },
        }),
        mid: thread("mid", {
          parent_thread_id: "grand",
          delegation: { status: "completed", role: "implementation", task_id: "mid", started_at: at(5), completed_at: new Date(NOW - 300).toISOString() },
        }),
        leaf: child("leaf", "mid"),
        otherMachine: thread("otherMachine", {
          parent_thread_id: "machine-parent",
          machineId: "m2",
          delegation: { status: "running", role: "implementation", task_id: "otherMachine", started_at: at(1) },
        }),
        otherSameId: thread("otherSameId", {
          parent_thread_id: "parent",
          machineId: "m2",
          delegation: { status: "running", role: "implementation", task_id: "otherSameId", started_at: at(1) },
        }),
      },
      threads: [
        thread("parent", { machineId: "m1" }),
        thread("recent-parent", { machineId: "m1" }),
        thread("stale-parent", { machineId: "m1" }),
        thread("grand", { machineId: "m1" }),
        thread("machine-parent", { machineId: "m1" }),
        thread("other-parent", { machineId: "m2" }),
      ],
    }),
  );
  assert.deepEqual(ids(result, "working"), ["parent", "grand"]);
  assert.ok(ids(result, "active").includes("recent-parent"));
  assert.ok(ids(result, "active").includes("stale-parent"));
  assert.ok(ids(result, "active").includes("machine-parent"));
  const parent = result.sections.working.entries.find((entry) => entry.thread.id === "parent");
  assert.equal(parent.busy, true);
  assert.equal(parent.childCount, 1);
  assert.deepEqual(parent.rows.map((row) => [row.thread.id, row.depth, row.child]), [
    ["parent", 0, false],
    ["running", 1, true],
  ]);
  assert.equal(result.sections.working.entries.find((entry) => entry.thread.id === "grand").childCount, 2);

  const recent = result.sections.active.entries.find((entry) => entry.thread.id === "recent-parent");
  assert.equal(recent.busy, false);
  assert.equal(recent.childCount, 1);
  assert.equal(result.sections.active.entries.find((entry) => entry.thread.id === "stale-parent").childCount, 0);
  // A child tagged with another machine never attaches to this machine's root.
  assert.equal(result.sections.active.entries.find((entry) => entry.thread.id === "machine-parent").childCount, 0);
  assert.equal(result.sections.working.entries.find((entry) => entry.thread.id === "parent").children.some((item) => item.id === "otherSameId"), false);

  // A folded parent keeps its count and busy flag but hides descendant rows.
  const folded = activitySections(
    base({
      now: NOW,
      expanded: { parent: false },
      children: { running: child("running", "parent") },
      threads: [thread("parent")],
    }),
  );
  const closed = folded.sections.working.entries[0];
  assert.equal(closed.busy, true);
  assert.equal(closed.childCount, 1);
  assert.deepEqual(closed.rows.map((row) => row.thread.id), ["parent"]);
  assert.equal(closed.rows[0].open, false);
});

test("selecting a child opens its visible ancestor chain by default", () => {
  const result = activitySections(
    base({
      now: NOW,
      selectedId: "leaf",
      children: {
        mid: thread("mid", {
          parent_thread_id: "grand",
          delegation: { status: "completed", role: "implementation", task_id: "mid", started_at: at(5), completed_at: new Date(NOW - 300).toISOString() },
        }),
        leaf: child("leaf", "mid"),
      },
      threads: [thread("grand")],
    }),
  );
  const entry = result.sections.working.entries[0];
  assert.deepEqual(entry.rows.map((row) => [row.thread.id, row.depth]), [
    ["grand", 0],
    ["mid", 1],
    ["leaf", 2],
  ]);
});

test("the merged thread list never promotes a child into a second feed card", () => {
  const root = thread("root");
  const nested = thread("child", { parent_thread_id: root.id, subagent: { name: "tester" } });
  const result = activitySections({ threads: [root, nested], projects: [project("p1")], spaceId: null });
  assert.equal(result.total, 1);
});

test("Home keeps pins above work and orders cards by latest activity without mutating sections", () => {
  const result = activitySections(base({ threads: [
    thread("older", { updated_at: at(8) }),
    thread("work", { status: "running", updated_at: at(9) }),
    thread("pin", { pinned: true, updated_at: at(30) }),
    thread("recent", { updated_at: at(1) }),
    thread("fresh work", { status: "running", updated_at: at(2) }),
  ] }));
  const order = filter => homeActivityOrder(result.sections, filter).map(e => e.thread.id);
  assert.deepEqual(order("all"), ["pin", "fresh work", "work", "recent", "older"]);
  assert.deepEqual(order("working"), ["fresh work", "work"]);
  assert.deepEqual(ids(result, "working"), ["work", "fresh work"]);
});
