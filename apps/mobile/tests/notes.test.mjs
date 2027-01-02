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
const model = await import("../src/state/notesModel.ts");
const { NoteSession, noteDrafts } = await import("../src/state/noteSession.ts");
const store = await import("../src/state/notes.ts");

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
const full = (id, patch = {}) => ({ ...summary(id), body: "", ...patch });
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("notes sort pinned first then newest, and folding keeps the newest row", () => {
  const list = model.sortNotes([
    summary("old", { updated_at: "2026-10-01T00:00:00Z" }),
    summary("new", { updated_at: "2026-10-03T00:00:00Z" }),
    summary("pin", { pinned: true, updated_at: "2026-09-01T00:00:00Z" }),
  ]);
  assert.deepEqual(list.map((n) => n.id), ["pin", "new", "old"]);
  const edited = model.applyNoteChange(list, { note: summary("old", { revision: 2, updated_at: "2026-10-05T00:00:00Z" }) });
  assert.deepEqual(edited.map((n) => n.id), ["pin", "old", "new"]);
  assert.equal(model.applyNoteChange(edited, { note: summary("old", { revision: 1 }) }), edited, "late older notification is ignored");
  assert.deepEqual(model.applyNoteChange(edited, { purged_id: "new" }).map((n) => n.id), ["pin", "old"]);
});

test("groups follow the list sections and show a pinned note once", () => {
  const notes = [
    summary("pinned-thread", { scope: "thread", project_id: "p1", pinned: true }),
    summary("g1"),
    summary("pn", { scope: "project", project_id: "p1" }),
    summary("tn", { scope: "thread", project_id: "p1", thread_id: "t" }),
    summary("chat", { scope: "thread", project_id: "free", thread_id: "c" }),
    summary("gone", { deleted_at: "2026-10-04T00:00:00Z", origin: "koko" }),
    summary("blank", { title: "" }),
    summary("blank-pinned", { title: "", pinned: true }),
  ];
  const g = model.groupNotes(notes, [{ id: "p1", name: "koko" }], (id) => id === "free");
  assert.deepEqual(g.pinned.map((n) => n.id), ["pinned-thread", "blank-pinned"]);
  assert.deepEqual(g.empty.map((n) => n.id), ["blank"]);
  assert.deepEqual(g.global.map((n) => n.id), ["g1"]);
  assert.equal(g.projects.length, 1);
  assert.deepEqual(g.projects[0].notes.map((n) => n.id), ["pn"]);
  assert.deepEqual(g.projects[0].threadNotes.map((n) => n.id), ["tn"]);
  assert.deepEqual(g.chats.map((n) => n.id), ["chat"]);
  assert.deepEqual(g.deleted.map((n) => n.id), ["gone"]);
});

test("search matches titles and previews locally and adds body hits", () => {
  const notes = [
    summary("a", { title: "Release plan" }),
    summary("b", { preview: "ship the release" }),
    summary("c", { title: "Groceries" }),
    summary("d", { title: "Misc", deleted_at: "2026-10-04T00:00:00Z" }),
  ];
  const { notes: found, snippets } = model.filterNotes(notes, " release ", [
    { id: "c", snippet: "…release milk…" },
    { id: "d", snippet: "…release…" },
    { id: "a", snippet: "…release…" },
  ]);
  assert.deepEqual(found.map((n) => n.id), ["a", "b", "c"]);
  assert.equal(snippets.get("c"), "…release milk…");
  assert.equal(snippets.has("a"), false);
  assert.equal(model.filterNotes(notes, "").notes, notes);
});

test("badges, titles, markdown and retention read plainly", () => {
  assert.equal(model.checklistBadge({ checklist: { done: 3, total: 7 } }), "3/7");
  assert.equal(model.checklistBadge({ checklist: { done: 7, total: 7 } }), "7/7");
  assert.equal(model.checklistBadge({ checklist: { done: 0, total: 0 } }), "");
  for (const checklist of [
    { done: 8, total: 7 },
    { done: -1, total: 7 },
    { done: 1.5, total: 7 },
    { done: 3, total: 7.5 },
    { done: Number.NaN, total: 7 },
    { done: 3, total: Number.POSITIVE_INFINITY },
  ])
    assert.equal(model.checklistBadge({ checklist }), "");
  assert.equal(model.noteTitle({ title: "  " }), "Untitled");
  assert.equal(model.noteTitle({ title: "", preview: "\n- [ ] Buy milk\nmore" }), "Buy milk");
  assert.equal(model.noteTitle({ title: "", preview: "## Plan for Q4" }), "Plan for Q4");
  assert.equal(model.isEmptyNote(summary("x", { title: " " })), true);
  assert.equal(model.isEmptyNote(summary("x", { title: "", preview: "text" })), false);
  assert.equal(model.isEmptyNote(summary("x", { title: "", checklist: { done: 0, total: 1 } })), false);
  assert.equal(model.noteMarkdown("Plan", "- [ ] one"), "# Plan\n\n- [ ] one\n");
  assert.equal(model.noteMarkdown("", "text"), "text");
  assert.equal(model.daysLeft("2026-10-01T00:00:00Z", Date.parse("2026-10-11T12:00:00Z")), 20);
  assert.equal(model.daysLeft("2026-08-01T00:00:00Z", Date.parse("2026-10-11T12:00:00Z")), 0);
  // A damaged deleted time reads as no count, never NaN; a future one caps at the retention.
  assert.equal(model.daysLeft("not-a-date", Date.parse("2026-10-11T12:00:00Z")), null);
  assert.equal(model.daysLeft("2027-10-11T12:00:00Z", Date.parse("2026-10-11T12:00:00Z")), 30);
});

function fakeDaemon(initial = full("n1", { body: "hello", revision: 3 })) {
  const calls = [];
  let current = initial;
  const listeners = new Set();
  const daemon = {
    calls,
    failNext: null,
    set(note) { current = note; },
    change(change) { listeners.forEach((fn) => fn(change)); },
    deps: {
      scope: "test",
      subscribeChanges: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
      async call(method, params) {
        calls.push({ method, params });
        if (daemon.failNext) { const e = daemon.failNext; daemon.failNext = null; throw e; }
        if (method === "notes.get") return { note: current };
        if (method === "notes.update") {
          if (params.expected_revision !== current.revision) throw Object.assign(new Error("conflict"), { code: -32004 });
          current = { ...current, ...(params.title !== undefined ? { title: params.title } : {}), body: params.body, revision: current.revision + 1 };
          return current;
        }
        if (method === "notes.create") { current = full("created", { title: params.title, body: params.body, scope: params.scope, project_id: params.project_id, revision: 1 }); return current; }
        throw new Error(`unexpected ${method}`);
      },
    },
  };
  return daemon;
}

test("autosave waits for typing to pause, then saves against the loaded revision", async (t) => {
  noteDrafts.clear();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const daemon = fakeDaemon();
  const session = new NoteSession({ kind: "id", id: "n1" }, daemon.deps);
  await session.sync();
  assert.equal(session.getSnapshot().body, "hello");
  session.setBody("hello w");
  t.mock.timers.tick(400);
  session.setBody("hello world");
  t.mock.timers.tick(400);
  assert.equal(daemon.calls.filter((c) => c.method === "notes.update").length, 0, "typing restarts the timer");
  assert.equal(session.getSnapshot().status, "dirty");
  t.mock.timers.tick(300);
  await tick();
  const update = daemon.calls.find((c) => c.method === "notes.update");
  assert.equal(update.params.expected_revision, 3);
  assert.equal(update.params.body, "hello world");
  const snap = session.getSnapshot();
  assert.equal(snap.status, "saved");
  assert.equal(snap.dirty, false);
  assert.equal(noteDrafts.size, 0);
});

test("a revision conflict keeps the draft until the reader chooses", async () => {
  noteDrafts.clear();
  const daemon = fakeDaemon();
  const session = new NoteSession({ kind: "id", id: "n1" }, daemon.deps);
  await session.sync();
  daemon.set(full("n1", { body: "theirs", revision: 4 }));
  session.setBody("mine");
  await session.flush();
  let snap = session.getSnapshot();
  assert.equal(snap.conflict, true);
  assert.equal(snap.status, "conflict");
  assert.equal(snap.body, "mine", "the draft is not lost");
  await session.keepMine();
  snap = session.getSnapshot();
  assert.equal(snap.conflict, false);
  assert.equal(snap.status, "saved");
  assert.equal(daemon.calls.filter((c) => c.method === "notes.update").at(-1).params.expected_revision, 4);

  daemon.set(full("n1", { body: "theirs again", revision: 9 }));
  session.setBody("mine again");
  await session.flush();
  assert.equal(session.getSnapshot().conflict, true);
  await session.loadTheirs();
  snap = session.getSnapshot();
  assert.equal(snap.body, "theirs again");
  assert.equal(snap.dirty, false);
  assert.equal(snap.conflict, false);
  assert.equal(noteDrafts.size, 0);
});

test("a failed save keeps the text and retries on request", async () => {
  noteDrafts.clear();
  const daemon = fakeDaemon();
  const session = new NoteSession({ kind: "id", id: "n1" }, daemon.deps);
  await session.sync();
  daemon.failNext = new Error("offline");
  session.setBody("kept");
  await session.flush();
  let snap = session.getSnapshot();
  assert.equal(snap.status, "error");
  assert.equal(snap.body, "kept");
  assert.equal(noteDrafts.size, 1, "draft survives leaving the screen");
  await session.retry();
  snap = session.getSnapshot();
  assert.equal(snap.status, "saved");
  assert.equal(snap.note.body, "kept");
});

test("an unsaved draft is restored on reopening and conflicts if the note moved on", async () => {
  noteDrafts.clear();
  const daemon = fakeDaemon();
  const first = new NoteSession({ kind: "id", id: "n1" }, daemon.deps);
  await first.sync();
  daemon.failNext = new Error("offline");
  first.setBody("draft text");
  await first.flush();
  daemon.set(full("n1", { body: "elsewhere", revision: 5 }));
  const second = new NoteSession({ kind: "id", id: "n1" }, daemon.deps);
  await second.sync();
  const snap = second.getSnapshot();
  assert.equal(snap.body, "draft text");
  assert.equal(snap.conflict, true);
});

test("a new note is created on the first non-empty save, never before", async () => {
  noteDrafts.clear();
  const daemon = fakeDaemon();
  const session = new NoteSession({ kind: "new", projectId: "p1" }, daemon.deps);
  assert.equal(session.getSnapshot().loaded, true);
  session.setBody("");
  await session.flush();
  assert.equal(daemon.calls.length, 0);
  session.setTitle("Plan");
  await session.flush();
  const create = daemon.calls.find((c) => c.method === "notes.create");
  assert.deepEqual({ scope: create.params.scope, project_id: create.params.project_id, title: create.params.title }, { scope: "project", project_id: "p1", title: "Plan" });
  session.setBody("- [ ] one");
  await session.flush();
  const update = daemon.calls.find((c) => c.method === "notes.update");
  assert.equal(update.params.id, "created");
  assert.equal(update.params.expected_revision, 1);
});

test("a brief is created as the project's brief on its first text and keeps its title", async () => {
  noteDrafts.clear();
  const daemon = fakeDaemon();
  const session = new NoteSession({ kind: "new", projectId: "p1", role: "brief" }, daemon.deps);
  session.setBody("   ");
  await session.flush();
  assert.equal(daemon.calls.length, 0);
  session.setBody("Ship small PRs.");
  await session.flush();
  const create = daemon.calls.find((c) => c.method === "notes.create");
  assert.deepEqual(create.params, { scope: "project", project_id: "p1", title: "Project brief", body: "Ship small PRs.", project_role: "brief" });
  session.setBody("Ship small PRs. One task each.");
  await session.flush();
  const update = daemon.calls.find((c) => c.method === "notes.update");
  assert.equal(update.params.id, "created");
  assert.equal("title" in update.params, false);
});

test("a thread note saves its text only, creating the note at revision 0", async () => {
  noteDrafts.clear();
  const daemon = fakeDaemon(null);
  const session = new NoteSession({ kind: "thread", threadId: "t1" }, daemon.deps);
  await session.sync();
  assert.equal(session.getSnapshot().note, null);
  daemon.set(full("thread-note", { scope: "thread", thread_id: "t1", title: "Fix login", revision: 0 }));
  session.setBody("remember this");
  await session.flush();
  const update = daemon.calls.find((c) => c.method === "notes.update");
  assert.deepEqual(update.params, { thread_id: "t1", expected_revision: 0, body: "remember this" });
});

test("another device's save refreshes a clean note", async () => {
  noteDrafts.clear();
  const daemon = fakeDaemon();
  const session = new NoteSession({ kind: "id", id: "n1" }, daemon.deps);
  session.attach();
  await session.sync();
  daemon.set(full("n1", { body: "from desktop", revision: 4 }));
  daemon.change({ note: summary("n1", { revision: 4 }) });
  await tick();
  assert.equal(session.getSnapshot().body, "from desktop");
  session.detach();
});

test("the notes list loads, follows notifications, offers undo, and ignores old daemons", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const handlers = new Map();
  let fail = null;
  const client = {
    onNotification(method, fn) { handlers.set(method, fn); return () => {}; },
    async call(method, params) {
      if (fail) throw fail;
      if (method === "notes.list") return { notes: [summary("a", { updated_at: "2026-10-01T00:00:00Z" })] };
      if (method === "notes.delete") return summary(params.id, { deleted_at: "2026-10-05T00:00:00Z", title: "Plan" });
      if (method === "notes.restore") return summary(params.id);
      throw new Error(method);
    },
  };
  store.resetNotes();
  store.attachNotes(client, () => true);
  await store.loadNotes();
  assert.equal(store.getNotes().loaded, true);
  assert.deepEqual(store.getNotes().notes.map((n) => n.id), ["a"]);
  handlers.get("notes.changed")({ note: summary("b", { updated_at: "2026-10-04T00:00:00Z" }) });
  assert.deepEqual(store.getNotes().notes.map((n) => n.id), ["b", "a"]);
  handlers.get("notes.changed")({ purged_id: "a" });
  assert.deepEqual(store.getNotes().notes.map((n) => n.id), ["b"]);
  await store.deleteNote("b");
  assert.equal(store.getNotes().undo.id, "b");
  assert.ok(store.getNotes().notes[0].deleted_at);
  t.mock.timers.tick(model.UNDO_MS + 10);
  assert.equal(store.getNotes().undo, null);
  await store.deleteNote("b");
  await store.restoreNote("b");
  assert.equal(store.getNotes().undo, null);
  assert.equal(store.getNotes().notes[0].deleted_at, undefined);
  await store.deleteNotes(["b"]);
  assert.deepEqual(store.getNotes().undo.ids, ["b"]);
  await store.restoreNotes(["b"]);
  assert.equal(store.getNotes().undo, null);
  assert.equal(store.getNotes().notes[0].deleted_at, undefined);

  store.resetNotes();
  assert.equal(store.getNotes().notes.length, 0, "switching computers clears notes");
  store.attachNotes(client, () => true);
  fail = Object.assign(new Error("Method not found"), { code: -32601 });
  await store.loadNotes();
  assert.equal(store.getNotes().unsupported, true);
  store.resetNotes();
});

test("the project filter keeps Global notes, or every note of one project", () => {
  const notes = [
    summary("g"),
    summary("pn", { scope: "project", project_id: "p1" }),
    summary("tn", { scope: "thread", project_id: "p1", thread_id: "t", pinned: true }),
    summary("other", { scope: "project", project_id: "p2" }),
    summary("gone", { scope: "project", project_id: "p1", deleted_at: "2026-10-04T00:00:00Z" }),
  ];
  const inSpace = (id) => !id || id === "p1";
  assert.deepEqual(model.scopeNotes(notes, "all", inSpace).map((n) => n.id), ["g", "pn", "tn", "gone"]);
  assert.deepEqual(model.scopeNotes(notes, "global", inSpace).map((n) => n.id), ["g"]);
  assert.deepEqual(model.scopeNotes(notes, "p1", inSpace).map((n) => n.id), ["pn", "tn", "gone"]);
  assert.deepEqual(model.scopeNotes(notes, "p2", inSpace).map((n) => n.id), ["other"]);
});

 test("queued note status names the pending delivery", () => {
  assert.equal(model.saveStatusText("saved", true), "Waiting for machine");
  assert.equal(model.saveStatusText("saved", false), "Saved");
});

test("project chips list All, Global, then projects with live notes by name", () => {
  const projects = [
    { id: "p2", name: "beta" },
    { id: "p1", name: "Alpha" },
    { id: "p3", name: "Gamma" },
    { id: "free", name: "Chats" },
    { id: "away", name: "Elsewhere" },
  ];
  const notes = [
    summary("g"),
    summary("a", { scope: "project", project_id: "p1" }),
    summary("b", { scope: "thread", project_id: "p2", thread_id: "t", pinned: true }),
    summary("gone", { scope: "project", project_id: "p3", deleted_at: "2026-10-04T00:00:00Z" }),
    summary("chat", { scope: "thread", project_id: "free", thread_id: "c" }),
    summary("other-space", { scope: "project", project_id: "away" }),
  ];
  const inSpace = (id) => !id || id !== "away";
  const isFreeChat = (id) => id === "free";
  assert.deepEqual(
    model.noteProjectChips(notes, projects, "all", inSpace, isFreeChat),
    [
      { id: "all", label: "All" },
      { id: "global", label: "Global" },
      { id: "p1", label: "Alpha" },
      { id: "p2", label: "beta" },
    ],
    "deleted-only, free-chat, and other-space projects get no chip",
  );
  // The active filter keeps its chip when its project empties or is elsewhere.
  assert.deepEqual(
    model.noteProjectChips(notes, projects, "p3", inSpace, isFreeChat).map((c) => c.id),
    ["all", "global", "p1", "p2", "p3"],
  );
  assert.deepEqual(
    model.noteProjectChips([], projects, "away", inSpace, isFreeChat),
    [
      { id: "all", label: "All" },
      { id: "global", label: "Global" },
      { id: "away", label: "Elsewhere" },
    ],
  );
  assert.deepEqual(
    model.noteProjectChips([], projects, "global", inSpace, isFreeChat).map((c) => c.id),
    ["all", "global"],
    "All and Global always show, even with no notes",
  );
  // A blank name falls back like the capsule, and a padded name trims, so a
  // chip never renders empty or reads as Show followed by blank notes.
  assert.deepEqual(
    model
      .noteProjectChips(
        [
          summary("blank-name", { scope: "project", project_id: "p4" }),
          summary("padded-name", { scope: "project", project_id: "p5" }),
        ],
        [
          { id: "p4", name: "  " },
          { id: "p5", name: " koko " },
        ],
        "all",
        inSpace,
        isFreeChat,
      )
      .slice(2),
    [
      { id: "p5", label: "koko" },
      { id: "p4", label: "Project" },
    ],
  );
});

test("pinned gallery is two columns until text size squeezes a card", () => {
  assert.equal(model.pinnedGalleryColumns(390), 2, "phone width at default text");
  assert.equal(model.pinnedGalleryColumns(390, 1.3), 1, "large text collapses to one");
  assert.equal(model.pinnedGalleryColumns(320), 1, "narrow phone is one column");
  assert.equal(model.pinnedGalleryColumns(760, 1.6), 2, "wide content stays two, never more");
  assert.equal(model.pinnedGalleryColumns(344), 2, "exactly 150 pt per card still pairs");
  assert.equal(model.pinnedGalleryColumns(343), 1);
  assert.deepEqual(model.pinnedGalleryRows([1, 2, 3], 2), [[1, 2], [3]]);
  assert.deepEqual(model.pinnedGalleryRows([1, 2, 3], 1), [[1], [2], [3]]);
  assert.deepEqual(model.pinnedGalleryRows([], 2), []);
});

test("pinned card preview does not repeat an untitled note's first line", () => {
  assert.equal(
    model.notePreviewText({ title: "Plan", preview: "ship it\nsoon" }),
    "ship it soon",
  );
  assert.equal(
    model.notePreviewText({ title: "", preview: "Buy milk\nand eggs for the week" }),
    "and eggs for the week",
  );
  assert.equal(model.notePreviewText({ title: "", preview: "Buy milk" }), "");
  for (const [preview, rest] of [
    ["- [ ] Buy milk\nand eggs", "and eggs"],
    ["## Plan for Q4\nship it", "ship it"],
    ["> Quoted start\nmore", "more"],
    ["1. First step\nthen this", "then this"],
    ["Buy  milk\nand eggs", "and eggs"],
  ])
    assert.equal(
      model.notePreviewText({ title: "", preview }),
      rest,
      `the borrowed title line is not repeated: ${JSON.stringify(preview)}`,
    );
  assert.equal(
    model.notePreviewText({ title: "", preview: "Buy milk" }, "…milk…"),
    "…milk…",
    "a search snippet shows as found",
  );
});

test("a saved message quotes the text and anchors the From link to its seq", () => {
  assert.equal(
    model.savedMessageMarkdown("first\n\nsecond", "Fix [parser]", "thread-1", 7),
    "> first\n>\n> second\n\n[From Fix \\[parser\\]](koko://thread/thread-1?seq=7)",
  );
  assert.equal(
    model.savedMessageMarkdown("hi", "", "thread-1"),
    "> hi\n\n[From Untitled thread](koko://thread/thread-1)",
  );
  assert.equal(
    model.savedMessageMarkdown("hi", "T", "thread-1", 0),
    "> hi\n\n[From T](koko://thread/thread-1)",
    "a non-positive seq anchors nothing",
  );
});

test("an excerpt comment sits between the quote and the link", () => {
  assert.equal(
    model.savedMessageMarkdown("warm the cache", "Thread", "thread-1", 7, { comment: "  this fixed the cold start  " }),
    "> warm the cache\n\nthis fixed the cold start\n\n[From Thread](koko://thread/thread-1?seq=7)",
  );
  assert.equal(
    model.savedMessageMarkdown("warm the cache", "Thread", "thread-1", 7, { comment: "   " }),
    "> warm the cache\n\n[From Thread](koko://thread/thread-1?seq=7)",
    "a blank comment writes nothing",
  );
  assert.equal(
    model.savedMessageMarkdown("let warm = true;", "Thread", "thread-1", 7, { codeLanguage: "rust", comment: "the fix" }),
    "> ```rust\n> let warm = true;\n> ```\n\nthe fix\n\n[From Thread](koko://thread/thread-1?seq=7)",
    "a code excerpt keeps its fence and its comment",
  );
});

test("a whole message saves whole, however long", () => {
  const text = "word ".repeat(2000).trim();
  const body = model.savedMessageMarkdown(text, "Thread", "thread-1", 7);
  assert.ok(body.includes(text));
  assert.ok(body.endsWith("[From Thread](koko://thread/thread-1?seq=7)"));
  assert.ok(!body.includes("Excerpt shortened."));
});

test("an excerpt is bounded to the quote cap and says so", () => {
  const body = model.savedMessageMarkdown("x".repeat(5000), "Thread", "thread-1", 7, {});
  assert.ok(body.includes("x".repeat(4000)));
  assert.ok(!body.includes("x".repeat(4001)));
  assert.ok(body.includes("\n\nExcerpt shortened.\n\n[From Thread]"));
  assert.equal(
    model.savedMessageMarkdown("warm the cache", "Thread", "thread-1", 7, {}),
    "> warm the cache\n\n[From Thread](koko://thread/thread-1?seq=7)",
    "a short excerpt quotes as before, with no shortened line",
  );
});

test("a code excerpt keeps its fence and language inside the quote", () => {
  assert.equal(
    model.savedMessageMarkdown("let warm = true;\nship(warm);", "Thread", "thread-1", 7, { codeLanguage: "rust" }),
    "> ```rust\n> let warm = true;\n> ship(warm);\n> ```\n\n[From Thread](koko://thread/thread-1?seq=7)",
  );
  assert.ok(
    model.savedMessageMarkdown("echo ```done```", "Thread", "thread-1", 7, { codeLanguage: "" })
      .startsWith("> ````\n> echo ```done```\n> ````"),
    "backticks in the code lengthen the fence",
  );
});

test("a note names its author: you, the Coordinator, its thread, or an agent", () => {
  const threads = [
    { id: "lead", title: "Lead", coordinator_project_id: "p1" },
    { id: "work", title: "  Fix login  ", coordinator_project_id: null },
    { id: "blank", title: "   ", coordinator_project_id: null },
  ];
  assert.equal(model.noteAuthor(summary("mine"), threads), "You");
  assert.equal(model.noteAuthor(summary("a", { created_by_thread: "lead" }), threads), "Coordinator");
  assert.equal(model.noteAuthor(summary("b", { created_by_thread: "work" }), threads), "Fix login");
  assert.equal(model.noteAuthor(summary("c", { created_by_thread: "blank" }), threads), "An agent");
  assert.equal(model.noteAuthor(summary("d", { created_by_thread: "gone" }), threads), "An agent");
});
