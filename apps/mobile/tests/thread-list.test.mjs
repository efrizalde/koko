import assert from "node:assert/strict";
import test from "node:test";
import {
  activityLine,
  bucketWord,
  comparisonLabels,
  DEFAULT_FILTER,
  emptyText,
  filterThreads,
  groupByProject,
  moveInOrder,
  orderProjects,
  projectSection,
  relativeTime,
  sectionWindow,
  threadAgents,
  threadBucket,
  threadRows,
  threadShelves,
} from "../src/state/threadList.ts";
import { LiveProgress } from "../../../packages/koko-client/src/liveProgress.ts";

const at = (minutesAgo) => new Date(Date.parse("2026-10-24T12:00:00Z") - minutesAgo * 60000).toISOString();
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
  ...extra,
});
const projects = [
  { id: "p1", name: "koko", space_id: "s1" },
  { id: "p2", name: "website", space_id: "s2" },
];
const working = (t) => t.status === "running";

test("filterThreads scopes by space, archived, agent and search, pinned first", () => {
  const threads = [
    thread("a", { updated_at: at(5) }),
    thread("b", { pinned: true, updated_at: at(50) }),
    thread("c", { project_id: "p2" }),
    thread("d", { status: "archived" }),
    thread("e", { provider: { kind: "codex", instance: "default" }, status: "running", tags: ["Urgent"] }),
    thread("child", { delegation: { status: "running" }, parent_thread_id: "a" }),
  ];
  const ids = (filter, spaceId = "s1") =>
    filterThreads({ threads, projects, spaceId, filter: { ...DEFAULT_FILTER, ...filter }, isWorking: working }).map((t) => t.id);
  assert.deepEqual(ids({}), ["b", "a", "e"]);
  assert.deepEqual(ids({}, null), ["b", "a", "c", "e"]);
  assert.deepEqual(ids({ archived: true }), ["d"]);
  assert.deepEqual(ids({ scope: "working" }), ["e"]);
  assert.deepEqual(ids({ scope: "pinned" }), ["b"]);
  assert.deepEqual(ids({ agent: "codex" }), ["e"]);
  assert.deepEqual(ids({ query: "KOK" }), ["b", "a", "e"]);
  // A Pal's conversations show under the Pal (#248), never in the ordinary list.
  const hidden = new Set(["a", "d"]);
  assert.deepEqual(filterThreads({ threads, projects, spaceId: "s1", filter: DEFAULT_FILTER, isWorking: working, hidden }).map((t) => t.id), ["b", "e"]);
  assert.deepEqual(filterThreads({ threads, projects, spaceId: "s1", filter: { ...DEFAULT_FILTER, archived: true }, isWorking: working, hidden }).map((t) => t.id), []);
  assert.deepEqual(ids({ query: "codex" }), ["e"]);
  assert.deepEqual(ids({ tag: "urgent" }), ["e"], "the tag filter matches case-insensitively");
  assert.deepEqual(ids({ tag: "waiting" }), []);
  const tagged = [
    thread("cafe", { tags: ["Café"] }),
    thread("city", { tags: ["İstanbul"] }),
    thread("plain", { tags: ["Istanbul"] }),
  ];
  const byTag = (tag) =>
    filterThreads({ threads: tagged, projects, spaceId: "s1", filter: { ...DEFAULT_FILTER, tag }, isWorking: working }).map((t) => t.id);
  assert.deepEqual(byTag("cafe"), ["cafe"], "the tag filter folds accents");
  assert.deepEqual(byTag("istanbul").sort(), ["city", "plain"], "the tag filter folds capital I and dotted capital I alike");
  assert.deepEqual(ids({ query: "urgent" }), ["e"], "search finds tags too");
});

test("filterThreads search is accent-insensitive, exact matches first", () => {
  const threads = [
    thread("plain", { title: "Cafe plain", updated_at: at(5) }),
    thread("accented", { title: "Café accented", updated_at: at(50) }),
    thread("decomposed", { title: "Café decomposed", updated_at: at(60) }),
    thread("hindi", { title: "किताब notes", updated_at: at(70) }),
  ];
  const ids = (query) =>
    filterThreads({ threads, projects, spaceId: "s1", filter: { ...DEFAULT_FILTER, query }, isWorking: working }).map((t) => t.id);
  assert.deepEqual(ids("café"), ["accented", "decomposed", "plain"]);
  assert.deepEqual(ids("cafe"), ["plain", "accented", "decomposed"]);
  assert.deepEqual(ids("किता"), ["hindi"]);
  assert.deepEqual(ids("कताब"), []);
});

test("threadRows nests working children under shown parents and opens them", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const top = [thread("a"), thread("b")];
  const children = [
    thread("c1", { parent_thread_id: "a", delegation: { status: "running", started_at: at(3) } }),
    thread("c2", { parent_thread_id: "a", delegation: { status: "completed", started_at: at(30), completed_at: at(20) } }),
    thread("orphan", { parent_thread_id: "zzz", delegation: { status: "running", started_at: at(3) } }),
  ];
  const rows = threadRows(top, children, {}, { now });
  assert.deepEqual(rows.map((r) => [r.thread.id, r.depth, r.child]), [["a", 0, false], ["c1", 1, true], ["b", 0, false]]);
  assert.equal(rows[0].open, true);
  assert.equal(rows[0].childCount, 1);
  const closed = threadRows(top, children, { a: false }, { now });
  assert.deepEqual(closed.map((r) => r.thread.id), ["a", "b"]);
});

test("project order: chosen first, then most recent; move swaps neighbours", () => {
  const list = [{ id: "x", name: "x" }, { id: "y", name: "y" }, { id: "z", name: "z" }];
  assert.deepEqual(orderProjects(list, ["z"], { x: at(50), y: at(5) }).map((p) => p.id), ["z", "y", "x"]);
  assert.deepEqual(moveInOrder(["x", "y", "z"], "z", -1), ["x", "z", "y"]);
  assert.deepEqual(moveInOrder(["x", "y", "z"], "x", -1), ["x", "y", "z"]);
});

test("groupByProject keeps free chats last", () => {
  const groups = groupByProject(
    [thread("a"), thread("f", { project_id: "00000000-0000-0000-0000-000000000001" }), thread("w", { project_id: "p2", updated_at: at(1) })],
    projects,
    [],
  );
  assert.deepEqual(groups.map((g) => g.name), ["website", "koko", "Free chats"]);
});

test("agents, empty copy and relative time", () => {
  assert.deepEqual(threadAgents([thread("a"), thread("b", { provider: { kind: "codex" } })], "pi"), ["claude-code", "codex", "pi"]);
  assert.equal(emptyText({ ...DEFAULT_FILTER, scope: "pinned" }, "Codex").title, "No pinned Codex threads");
  assert.equal(emptyText({ ...DEFAULT_FILTER, query: " zz " }).title, "No threads match “zz”");
  const now = Date.parse("2026-10-24T12:00:00Z");
  assert.equal(relativeTime(at(0.5), now), "Now");
  assert.equal(relativeTime(at(90), now), "1h");
  assert.equal(relativeTime(at(60 * 24 * 15), now), "2w");
  assert.equal(relativeTime("not a date", now), "");
  assert.equal(relativeTime("", now), "");
  assert.equal(relativeTime(at(5), Number.NaN), "");
});

test("sections page: ten first, twenty more per tap, never past the total", () => {
  assert.deepEqual(sectionWindow(91, 0), { shown: 10, remaining: 81 });
  assert.deepEqual(sectionWindow(91, 1), { shown: 30, remaining: 61 });
  assert.deepEqual(sectionWindow(91, 4), { shown: 90, remaining: 1 });
  assert.deepEqual(sectionWindow(91, 5), { shown: 91, remaining: 0 });
  assert.deepEqual(sectionWindow(4, 0), { shown: 4, remaining: 0 });
  assert.deepEqual(sectionWindow(0, 2), { shown: 0, remaining: 0 });
  assert.deepEqual(sectionWindow(100, 0, 30), { shown: 30, remaining: 70 });
});

test("projectSection folds inactive threads into Older unless a filter lists everything", () => {
  const old = { older_at: at(5000) };
  const threads = [
    thread("a"),
    thread("b", old),
    thread("c", { ...old, pinned: true }),
    thread("d", { ...old, keep_out_of_older: true }),
    thread("e", old),
    thread("f", { ...old, status: "running" }),
  ];
  const ids = (section) => ({ recent: section.recent.map((t) => t.id), older: section.older.map((t) => t.id) });
  assert.deepEqual(ids(projectSection(threads, false, {})), { recent: ["a", "c", "d", "f"], older: ["b", "e"] });
  // A finished turn the reader hasn't seen keeps the thread in the main list.
  assert.deepEqual(ids(projectSection(threads, false, { unread: { e: true } })), { recent: ["a", "c", "d", "e", "f"], older: ["b"] });
  assert.deepEqual(ids(projectSection(threads, true, {})), { recent: ["a", "b", "c", "d", "e", "f"], older: [] });
});

test("projectSection folds a failed thread into Older once its attention claim expires", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const threads = [
    thread("fresh", { status: "failed", older_at: at(5000), updated_at: at(60) }),
    thread("stale", { status: "failed", older_at: at(5000), updated_at: at(300) }),
  ];
  const ids = (section) => ({ recent: section.recent.map((t) => t.id), older: section.older.map((t) => t.id) });
  // Four hours after the failure the claim expires: the stale failure folds away, the fresh one still asks.
  assert.deepEqual(ids(projectSection(threads, false, { now })), { recent: ["fresh"], older: ["stale"] });
  // Judged two hours earlier, both still claim attention and stay in the main list.
  assert.deepEqual(ids(projectSection(threads, false, { now: now - 7200000 })), { recent: ["fresh", "stale"], older: [] });
});

test("shelves: pinning does not change the bucket, needs-you and running claim pinned threads", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const threads = [
    thread("pin-idle", { pinned: true, updated_at: at(30) }),
    thread("pin-running", { pinned: true, status: "running", updated_at: at(20) }),
    thread("pin-blocked", { pinned: true, status: "awaiting-approval", updated_at: at(40) }),
    thread("plain", { updated_at: at(5) }),
  ];
  const signals = { now, pending: { "pin-blocked": { own: "approval" } } };
  assert.equal(threadBucket(threads[1], signals, working), "running");
  assert.equal(threadBucket(threads[2], signals, working), "approval");
  const shelves = threadShelves(threads, signals, working);
  assert.deepEqual(shelves.pinned.map((t) => t.id), ["pin-idle"]);
  assert.deepEqual(shelves.running.map((t) => t.id), ["pin-running"]);
  assert.deepEqual(shelves.needsYou.map((t) => t.id), ["pin-blocked"]);
  assert.deepEqual(shelves.recent.map((t) => t.id), ["plain"]);
  assert.deepEqual(shelves.counts, { running: 1, needsYou: 1, review: 0 });
  assert.equal(shelves.newestNeedsYou.id, "pin-blocked");
});

test("shelves: needs-you urgency is approval, input, failed, done-unseen, newest first within a kind", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const threads = [
    thread("done-new", { updated_at: at(1) }),
    thread("failed", { status: "failed", updated_at: at(2) }),
    thread("input", { status: "awaiting-approval", updated_at: at(3) }),
    thread("approval-old", { status: "awaiting-approval", updated_at: at(50) }),
    thread("approval-new", { status: "awaiting-approval", updated_at: at(10) }),
    thread("child-asks", { status: "running", updated_at: at(4) }),
    thread("done-old", { updated_at: at(60) }),
    thread("stale-failed", { status: "failed", updated_at: at(300) }),
  ];
  const signals = {
    now,
    unread: { "done-new": true, "done-old": true },
    pending: {
      input: { own: "question" },
      "approval-old": { own: "approval" },
      "approval-new": { own: "approval" },
      "child-asks": { child: "question" },
    },
  };
  const shelves = threadShelves(threads, signals, working);
  assert.deepEqual(
    shelves.needsYou.map((t) => t.id),
    ["approval-new", "approval-old", "input", "child-asks", "failed", "done-new", "done-old"],
  );
  // The expired failure and nothing else falls through to Recent.
  assert.deepEqual(shelves.recent.map((t) => t.id), ["stale-failed"]);
  assert.deepEqual(shelves.counts, { running: 0, needsYou: 5, review: 2 });
  // Newest waiting thread by update, not the urgency head.
  assert.equal(shelves.newestNeedsYou.id, "failed");
  assert.equal(bucketWord("approval"), "Needs approval");
  assert.equal(bucketWord("input"), "Needs input");
  assert.equal(bucketWord("review"), "To review");
  assert.equal(bucketWord("recent"), null);
});

test("shelves: recent keeps caller order and pages with Show more; empty shelves stay empty", () => {
  const threads = Array.from({ length: 25 }, (_, i) => thread(`r${i}`, { updated_at: at(i) }));
  const shelves = threadShelves(threads, {}, working);
  assert.deepEqual(shelves.recent.map((t) => t.id), threads.map((t) => t.id));
  assert.deepEqual(shelves.counts, { running: 0, needsYou: 0, review: 0 });
  assert.equal(shelves.newestNeedsYou, null);
  const first = sectionWindow(shelves.recent.length, 0);
  assert.deepEqual(first, { shown: 10, remaining: 15 });
  assert.deepEqual(sectionWindow(shelves.recent.length, 1), { shown: 25, remaining: 0 });
});

test("activityLine omits kinds with none and the whole line when nothing is live", () => {
  const summary = (agents, processes, monitors) => ({
    thread_id: "t",
    active_agents: agents,
    active_processes: processes,
    active_monitors: monitors,
  });
  assert.equal(activityLine([]), null);
  assert.equal(activityLine([summary(0, 0, 0)]), null);
  assert.equal(activityLine([summary(1, 0, 0), summary(1, 1, 0)]), "2 agents · 1 process");
  assert.equal(activityLine([summary(0, 2, 1)]), "2 processes · 1 monitor");
});

test("shelves: snoozed threads sit on their own shelf, out of counts, blocked stays in needs-you", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const threads = [
    thread("snoozed-running", { status: "running", snoozed_until: "2026-10-24T14:00:00Z", updated_at: at(5) }),
    thread("snoozed-forever", { snoozed_indefinitely: true, updated_at: at(6) }),
    thread("snoozed-blocked", { status: "awaiting-approval", snoozed_indefinitely: true, updated_at: at(7) }),
    thread("plain", { updated_at: at(8) }),
  ];
  const shelves = threadShelves(threads, { now }, working);
  assert.deepEqual(shelves.snoozed.map((t) => t.id), ["snoozed-running", "snoozed-forever"]);
  assert.deepEqual(shelves.needsYou.map((t) => t.id), ["snoozed-blocked"]);
  assert.deepEqual(shelves.recent.map((t) => t.id), ["plain"]);
  assert.deepEqual(shelves.counts, { running: 0, needsYou: 1, review: 0 });
});

test("live progress raises a running thread in filter and shelves order (#658)", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const threads = [
    thread("old-running", { status: "running", updated_at: at(60 * 24) }),
    thread("newer-idle", { updated_at: at(5) }),
    thread("other-running", { status: "running", updated_at: at(30) }),
  ];
  const progressOf = (t) => (t.id === "old-running" ? now - 60_000 : undefined);
  const top = filterThreads({
    threads, projects, spaceId: "s1", filter: DEFAULT_FILTER, isWorking: working, progressOf,
  });
  assert.deepEqual(top.map((t) => t.id), ["old-running", "newer-idle", "other-running"]);
  const shelves = threadShelves(top, { now }, working, progressOf);
  assert.deepEqual(shelves.running.map((t) => t.id), ["old-running", "other-running"]);
  // Without live progress the persisted order stands.
  const plain = filterThreads({
    threads, projects, spaceId: "s1", filter: DEFAULT_FILTER, isWorking: working,
  });
  assert.deepEqual(plain.map((t) => t.id), ["newer-idle", "other-running", "old-running"]);
});

test("shelves and grouped sections keep running order through steady ticks (#745)", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const threads = [
    thread("a", { status: "running", project_id: "p1", updated_at: at(60 * 24) }),
    thread("b", { status: "running", project_id: "p2", updated_at: at(60 * 24) }),
  ];
  const progress = new LiveProgress();
  const progressOf = (t) => progress.get(null, t.id);
  let seq = 0;
  const tick = (thread_id, atMs) => progress.note(null, {
    kind: "assistant_text_delta", seq: ++seq, thread_id, at: new Date(atMs).toISOString(),
    message_id: "m", origin: { kind: "root" }, delta: "x".repeat(64),
  });
  // b anchors after a, so b leads the running shelf and its project group.
  assert.equal(tick("a", now - 120_000), true);
  assert.equal(tick("b", now - 60_000), true);
  const orders = () => ({
    shelf: threadShelves(threads, { now }, working, progressOf).running.map((t) => t.id),
    groups: groupByProject(threads, projects, [], progressOf).map((g) => g.projectId),
    list: filterThreads({ threads, projects, spaceId: null, filter: DEFAULT_FILTER, isWorking: working, progressOf }).map((t) => t.id),
  });
  assert.deepEqual(orders(), { shelf: ["b", "a"], groups: ["p2", "p1"], list: ["b", "a"] });
  // Steady ticks from both threads refresh in place in every view.
  assert.equal(tick("a", now - 30_000), false);
  assert.equal(tick("b", now - 10_000), false);
  assert.equal(tick("a", now), false);
  assert.deepEqual(orders(), { shelf: ["b", "a"], groups: ["p2", "p1"], list: ["b", "a"] });
});

test("shelves: an unseen mention leads Needs you and wakes its group from Snoozed", () => {
  const now = Date.parse("2026-10-24T12:00:00Z");
  const threads = [
    thread("approval", { status: "awaiting-approval", updated_at: at(1) }),
    thread("mentioned-old", { updated_at: at(90) }),
    thread("mentioned-snoozed", { updated_at: at(80), snoozed_indefinitely: true }),
    thread("snoozed", { updated_at: at(70), snoozed_indefinitely: true }),
    thread("plain", { updated_at: at(5) }),
  ];
  const signals = {
    now,
    pending: { approval: { own: "approval" } },
    mentions: { "mentioned-old": "2026-10-24T10:00:00Z", "mentioned-snoozed": "2026-10-24T11:00:00Z" },
  };
  const shelves = threadShelves(threads, signals, working);
  assert.deepEqual(shelves.needsYou.map((t) => t.id), ["mentioned-snoozed", "mentioned-old", "approval"]);
  assert.deepEqual(shelves.snoozed.map((t) => t.id), ["snoozed"]);
  assert.deepEqual(shelves.recent.map((t) => t.id), ["plain"]);
  assert.equal(shelves.counts.needsYou, 3);
});

test("comparisonLabels numbers live runs oldest first and drops archived or lone runs", () => {
  const threads = [
    thread("third", { comparison_group_id: "g1", created_at: at(30) }),
    thread("first", { comparison_group_id: "g1", created_at: at(50) }),
    thread("second", { comparison_group_id: "g1", created_at: at(40) }),
    thread("archived", { comparison_group_id: "g1", status: "archived", created_at: at(60) }),
    thread("lone", { comparison_group_id: "g2", created_at: at(50) }),
    thread("plain", { created_at: at(50) }),
  ];
  assert.deepEqual([...comparisonLabels(threads)], [
    ["first", "Compare 1 of 3"],
    ["second", "Compare 2 of 3"],
    ["third", "Compare 3 of 3"],
  ]);
});

test("message matches add a thread once without bypassing list filters", () => {
  const threads = [thread("old"), thread("second", { project_id: "p2" }), thread("closed", { status: "archived" }), thread("needle")];
  const messageHits = new Map(threads.map((t) => [t.id, { thread: t, matched_seq: 4 }]));
  const search = (overrides) => filterThreads({
    threads, projects, spaceId: "s1", filter: { ...DEFAULT_FILTER, query: "needle", ...overrides },
    isWorking: working, messageHits,
  }).map((t) => t.id);
  assert.deepEqual(search({}), ["needle", "old"]);
  messageHits.set("older", { thread: thread("older"), matched_seq: 7 });
  assert.deepEqual(search({}).sort(), ["needle", "old", "older"]);
  assert.deepEqual(search({ archived: true }), ["closed"]);
  assert.deepEqual(search({ scope: "pinned" }), []);
});
