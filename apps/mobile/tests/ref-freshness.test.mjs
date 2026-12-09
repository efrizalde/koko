import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "react")
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent("export const useSyncExternalStore = () => undefined; export const useCallback = (fn) => fn;")}`,
      };
    const url = specifier.startsWith(".") && context.parentURL ? new URL(specifier, context.parentURL) : null;
    if (url?.protocol === "file:" && !/\.[a-z]+$/i.test(url.pathname) && existsSync(fileURLToPath(url) + ".ts"))
      return { shortCircuit: true, url: url.href + ".ts" };
    return next(specifier, context);
  },
});
const fresh = await import("../src/state/refFreshness.ts");
const tasks = await import("../src/state/tasks.ts");
const notes = await import("../src/state/notes.ts");

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("a missing reference stays pending until a read that started after it rendered confirms it gone", () => {
  const tracker = fresh.createRefTracker();
  const early = fresh.noteReadStarted(tracker);
  assert.deepEqual(fresh.noteMissingRef(tracker, "x"), { freshness: "pending", shouldRefresh: true });
  fresh.noteRefreshQueued(tracker, "x");
  // The read already in flight started before the reference rendered: it proves nothing.
  fresh.noteReadCompleted(tracker, early, new Set());
  assert.equal(fresh.refFreshness(tracker, "x", false), "pending");
  const later = fresh.noteReadStarted(tracker);
  fresh.noteReadCompleted(tracker, later, new Set());
  assert.equal(fresh.refFreshness(tracker, "x", false), "deleted");
  assert.deepEqual(fresh.noteMissingRef(tracker, "x"), { freshness: "deleted", shouldRefresh: false });
});

test("two references to the same missing id share one refresh", () => {
  const tracker = fresh.createRefTracker();
  assert.equal(fresh.noteMissingRef(tracker, "x").shouldRefresh, true);
  fresh.noteRefreshQueued(tracker, "x");
  assert.equal(fresh.noteMissingRef(tracker, "x").shouldRefresh, false, "second reference does not ask again");
  assert.equal(fresh.noteMissingRef(tracker, "y").shouldRefresh, true, "another id may still ask");
});

test("an item that appears in the fresh read reads live again", () => {
  const tracker = fresh.createRefTracker();
  fresh.noteMissingRef(tracker, "x");
  fresh.noteRefreshQueued(tracker, "x");
  const seq = fresh.noteReadStarted(tracker);
  fresh.noteReadCompleted(tracker, seq, new Set(["x"]));
  assert.equal(fresh.refFreshness(tracker, "x", true), "live");
  // A later disappearance starts a new cycle instead of reusing the old record.
  assert.deepEqual(fresh.noteMissingRef(tracker, "x"), { freshness: "pending", shouldRefresh: true });
});

test("an explicit deleted signal reads deleted at once, with no read", () => {
  const tracker = fresh.createRefTracker();
  fresh.noteRefDeleted(tracker, "x");
  assert.equal(fresh.refFreshness(tracker, "x", false), "deleted");
  assert.deepEqual(fresh.noteMissingRef(tracker, "x"), { freshness: "deleted", shouldRefresh: false });
  assert.equal(fresh.refFreshness(tracker, "y", true, true), "deleted", "a deleted flag on a present item wins");
  fresh.noteRefPresent(tracker, "x");
  assert.equal(fresh.refFreshness(tracker, "x", true), "live", "a restore clears the record");
});

test("a failed read confirms nothing and does not retry in a loop", () => {
  const tracker = fresh.createRefTracker();
  fresh.noteMissingRef(tracker, "x");
  fresh.noteRefreshQueued(tracker, "x");
  const seq = fresh.noteReadStarted(tracker);
  fresh.noteReadFailed(tracker, seq);
  assert.equal(fresh.refFreshness(tracker, "x", false), "pending");
  assert.equal(fresh.noteMissingRef(tracker, "x").shouldRefresh, false);
});

function fakeClient() {
  const handlers = new Map();
  const calls = [];
  const client = {
    handlers,
    calls,
    respond: {},
    onNotification(name, fn) {
      handlers.set(name, fn);
    },
    async call(method, params) {
      calls.push(method);
      const answer = client.respond[method];
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer(params) : answer;
    },
  };
  return client;
}

const task = (id) => ({
  id,
  key: `ADE-${id}`,
  scope: "project",
  project_id: "p1",
  title: `Task ${id}`,
  body: "",
  status: "todo",
  priority: 0,
  rank: 0,
  note_ids: [],
  runs: [],
  revision: 1,
  created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:00Z",
  status_changed_at: "2026-10-01T00:00:00Z",
});

const listCalls = (client, method) => client.calls.filter((m) => m === method).length;

test("a task reference missing from the list triggers one fresh read, then reads deleted", async () => {
  const client = fakeClient();
  client.respond["tasks.items.list"] = { tasks: [task("1")] };
  tasks.attachTasks(client, () => true);
  await tasks.loadTasks();
  assert.equal(tasks.getTaskRefFreshness("1"), "live");

  let release;
  client.respond["tasks.items.list"] = () =>
    new Promise((resolve) => {
      release = () => resolve({ tasks: [task("1")] });
    });
  tasks.ensureTaskRefFresh("9");
  tasks.ensureTaskRefFresh("9");
  assert.equal(listCalls(client, "tasks.items.list"), 2, "exactly one fresh read for both references");
  assert.equal(tasks.getTaskRefFreshness("9"), "pending", "still a link while the read is pending");
  release();
  await tick();
  assert.equal(tasks.getTaskRefFreshness("9"), "deleted", "the fresh read still lacks it");
  tasks.ensureTaskRefFresh("9");
  assert.equal(listCalls(client, "tasks.items.list"), 2, "a confirmed deletion never asks again");
  tasks.resetTasks();
});

test("a task created on another machine turns live when the fresh read lands", async () => {
  const client = fakeClient();
  client.respond["tasks.items.list"] = { tasks: [] };
  tasks.attachTasks(client, () => true);
  await tasks.loadTasks();
  client.respond["tasks.items.list"] = { tasks: [task("7")] };
  tasks.ensureTaskRefFresh("7");
  assert.equal(tasks.getTaskRefFreshness("7"), "pending");
  await tick();
  assert.equal(tasks.getTaskRefFreshness("7"), "live");
  tasks.resetTasks();
});

test("a read already in flight cannot confirm a task deleted; a queued one can", async () => {
  const client = fakeClient();
  const releases = [];
  client.respond["tasks.items.list"] = () =>
    new Promise((resolve) => {
      releases.push(() => resolve({ tasks: [] }));
    });
  tasks.attachTasks(client, () => true);
  const first = tasks.loadTasks();
  tasks.ensureTaskRefFresh("5");
  releases[0]();
  await first;
  await tick();
  assert.equal(tasks.getTaskRefFreshness("5"), "pending", "the first read started before the reference rendered");
  assert.equal(listCalls(client, "tasks.items.list"), 2, "a follow-up read was queued");
  releases[1]();
  await tick();
  assert.equal(tasks.getTaskRefFreshness("5"), "deleted");
  tasks.resetTasks();
});

test("a task delete signal reads deleted immediately, without a read", async () => {
  const client = fakeClient();
  client.respond["tasks.items.list"] = { tasks: [task("3")] };
  tasks.attachTasks(client, () => true);
  await tasks.loadTasks();
  client.handlers.get("tasks.items.changed")({ deleted_id: "3" });
  assert.equal(tasks.getTaskRefFreshness("3"), "deleted");
  tasks.ensureTaskRefFresh("3");
  assert.equal(listCalls(client, "tasks.items.list"), 1, "no fresh read for an explicit deletion");
  tasks.resetTasks();
});

const summary = (id, patch = {}) => ({
  id,
  scope: "global",
  title: id,
  preview: "",
  checklist: { done: 0, total: 0 },
  pinned: false,
  revision: 1,
  created_at: "2026-10-01T00:00:00Z",
  updated_at: "2026-10-01T00:00:00Z",
  ...patch,
});

test("a note reference missing from the list triggers one fresh read, then reads deleted", async () => {
  const client = fakeClient();
  client.respond["notes.list"] = { notes: [summary("n1")] };
  notes.attachNotes(client, () => true);
  await notes.loadNotes();
  assert.equal(notes.getNoteRefFreshness("n1"), "live");

  let release;
  client.respond["notes.list"] = () =>
    new Promise((resolve) => {
      release = () => resolve({ notes: [summary("n1"), summary("n2")] });
    });
  notes.ensureNoteRefFresh("n2");
  notes.ensureNoteRefFresh("n2");
  assert.equal(listCalls(client, "notes.list"), 2, "exactly one fresh read for both references");
  assert.equal(notes.getNoteRefFreshness("n2"), "pending");
  release();
  await tick();
  assert.equal(notes.getNoteRefFreshness("n2"), "live", "the fresh read brought the note back");

  client.respond["notes.list"] = { notes: [summary("n1"), summary("n2")] };
  notes.ensureNoteRefFresh("gone");
  await tick();
  assert.equal(notes.getNoteRefFreshness("gone"), "deleted", "still missing after the fresh read");
  notes.resetNotes();
});

test("a note with deleted_at reads deleted immediately, without a read", async () => {
  const client = fakeClient();
  client.respond["notes.list"] = { notes: [summary("n1", { deleted_at: "2026-10-04T00:00:00Z" })] };
  notes.attachNotes(client, () => true);
  await notes.loadNotes();
  assert.equal(notes.getNoteRefFreshness("n1"), "deleted");
  notes.ensureNoteRefFresh("n1");
  assert.equal(listCalls(client, "notes.list"), 1, "no fresh read for an explicit deletion");
  notes.resetNotes();
});
