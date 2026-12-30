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

const model = await import("../src/state/palsModel.ts");
const { createTurnRows } = await import("../src/state/turnRows.ts");

const pal = (id, patch = {}, profile = {}) => ({
  id,
  version: 1,
  status: "active",
  home_dir: `/pals/${id}`,
  created_at: "2026-12-01T00:00:00Z",
  updated_at: "2026-12-01T00:00:00Z",
  thread_ids: [`t-${id}`],
  canonical_thread_id: `t-${id}`,
  ...patch,
  profile: {
    name: id,
    description: "",
    avatar: { kind: "emoji", emoji: "🙂" },
    soul: "",
    user_context: "",
    system_prompt: "",
    capabilities: { memory: true, tasks: true, automations: true, own_skills: true, model: {} },
    ...profile,
  },
});

const thread = (id, patch = {}) => ({ id, status: "idle", project_id: "free", updated_at: "2026-12-01T00:00:00Z", ...patch });

test("pinned Pals come first, then the most recent activity; hidden ones only when asked", () => {
  const list = [
    pal("old", { last_activity_at: "2026-12-02T00:00:00Z" }),
    pal("new", { last_activity_at: "2026-12-10T00:00:00Z" }),
    pal("pinned", { pinned: true, last_activity_at: "2026-11-01T00:00:00Z" }),
    pal("hidden", { hidden: true, last_activity_at: "2026-12-20T00:00:00Z" }),
    pal("going", { status: "deleting" }),
  ];
  assert.deepEqual(model.sortPals(list).map((p) => p.id), ["pinned", "new", "old"]);
  assert.deepEqual(model.sortPals(list, true).map((p) => p.id), ["pinned", "hidden", "new", "old"]);
});

test("every Pal thread leaves the ordinary lists, and a thread finds its Pal", () => {
  const list = [pal("a", { thread_ids: ["t-a", "side-a"] }), pal("b", { thread_ids: undefined })];
  assert.deepEqual([...model.palThreadIds(list)].sort(), ["side-a", "t-a", "t-b"]);
  assert.equal(model.palForThread(list, "side-a")?.id, "a");
  assert.equal(model.palForThread(list, "t-b")?.id, "b");
  assert.equal(model.palForThread(list, "elsewhere"), undefined);
});

test("waiting for you beats an error, an error beats unread, unread beats paused", () => {
  const threads = new Map([
    ["t-a", thread("t-a", { status: "awaiting-approval" })],
    ["t-b", thread("t-b")],
  ]);
  const unread = { unread: { "t-b": true } };
  assert.equal(model.palMark(pal("a", { status: "error" }), threads, unread), "waiting");
  assert.equal(model.palMark(pal("b", { status: "error" }), threads, unread), "error");
  assert.equal(model.palMark(pal("b", { status: "paused" }), threads, unread), "unread");
  assert.equal(model.palMark(pal("b", { status: "paused" }), threads, {}), "paused");
  assert.equal(model.palMark(pal("b"), threads, {}), null);
  assert.equal(model.palSubtitle(pal("b", {}, { description: "\nI help with travel.\nMore" }), null), "I help with travel.");
  assert.equal(model.palSubtitle(pal("b", { hidden: true }), "paused"), "Hidden · Paused");
});

test("an avatar is the emoji, the uploaded image, else the initial on the Pal's hue", () => {
  assert.equal(model.avatarView(pal("a")).kind, "emoji");
  assert.deepEqual(model.avatarView(pal("a", {}, { avatar: { kind: "image", revision: 3 }, hue: 10 })), { kind: "image", revision: 3, background: "hsl(10, 52%, 46%)" });
  const initial = model.avatarView(pal("a", {}, { name: "élise", avatar: { kind: "preset", id: "koko" } }));
  assert.equal(initial.kind, "initial");
  assert.equal(initial.letter, "É");
  assert.equal(model.avatarView(pal("same")).background, model.avatarView(pal("same")).background);
});

test("a preset fills only untouched fields, and Create names what is missing", () => {
  const preset = { id: "p", name: "Mira", description: "A planner", avatar: { kind: "emoji", emoji: "🗺️" }, hue: 200, soul: "Calm and exact." };
  const draft = { ...model.EMPTY_PAL_DRAFT, name: "Ada" };
  const filled = model.applyPreset(draft, new Set(["name"]), preset);
  assert.deepEqual(filled, { name: "Ada", description: "A planner", emoji: "🗺️", soul: "Calm and exact.", hue: 200, model: {} });
  assert.equal(model.applyPreset(filled, new Set(["name", "emoji"]), { ...preset, avatar: { kind: "emoji", emoji: "🐙" }, hue: 5 }).emoji, "🗺️");
  assert.equal(model.createProblem(model.EMPTY_PAL_DRAFT), "Add a name to create this Pal.");
  assert.equal(model.createProblem({ ...filled, soul: "x".repeat(12002) }), "The personality is 2 characters too long.");
  assert.equal(model.createProblem(filled), "Choose a model to create this Pal.");
  assert.equal(model.createProblem({ ...filled, model: { provider: { kind: "codex", instance: "default" } } }), "Choose a model to create this Pal.");
  const chosen = { provider: { kind: "codex", instance: "default" }, model: "gpt-5.4" };
  const ready = { ...filled, model: chosen };
  assert.equal(model.createProblem(ready), null);
  const params = model.createParams({ ...ready, name: " Ada " });
  assert.deepEqual(params.capabilities.model, chosen);
  assert.equal(params.name, "Ada");
  assert.equal(model.charCount("héllo", 12000), "5 / 12000");
});

test("a page saves only what it changed", () => {
  const base = pal("a", {}, { name: "Ada", description: "Hi", soul: "Old soul" });
  const draft = { ...model.editDraftOf(base), name: " Ada ", soul: "New soul", emoji: "🐙" };
  assert.deepEqual(model.editChanges("profile", base, draft), { avatar: { kind: "emoji", emoji: "🐙" } });
  assert.deepEqual(model.editChanges("soul", base, draft), { soul: "New soul" });
  assert.deepEqual(model.editChanges("user_context", base, draft), {});
  assert.equal(model.editDirty("user_context", base, draft), false);
  assert.equal(model.editProblem("profile", { ...draft, name: "  " }), "Add a name to save.");
  assert.equal(model.editProblem("user_context", { ...draft, user_context: "y".repeat(12001) }), "The text is 1 character too long.");
});

test("a conflict is the daemon's CONFLICT code or a conflict problem", () => {
  assert.equal(model.isConflict({ code: -32004 }), true);
  assert.equal(model.isConflict({ code: -32000, data: { problem: { kind: "conflict" } } }), true);
  assert.equal(model.isConflict({ code: -32000 }), false);
  assert.equal(model.isConflict(null), false);
});

test("memories group by type in the surface's order, newest first", () => {
  const entry = (name, type, updated_at) => ({ name, type, title: name, description: "", updated_at });
  const groups = model.groupMemories([
    entry("r", "reference", "2026-12-01"),
    entry("f1", "feedback", "2026-12-01"),
    entry("f2", "feedback", "2026-12-05"),
    entry("u", "user", "2026-12-02"),
  ]);
  assert.deepEqual(groups.map((g) => g.title), ["About you", "Your preferences", "References"]);
  assert.deepEqual(groups[1].entries.map((e) => e.name), ["f2", "f1"]);
  assert.equal(model.plainSnippet("likes **short**\n answers"), "likes short answers");
  const scope = { kind: "pal", pal_id: "a" };
  assert.equal(model.memoryChangeHits({ scope, name: "x" }, scope, "x"), true);
  assert.equal(model.memoryChangeHits({ scope, name: "y" }, scope, "x"), false);
  assert.equal(model.memoryChangeHits({ scope: { kind: "pal", pal_id: "b" } }, scope), false);
  assert.equal(model.memoryChangeHits({ scope: { kind: "user" } }, { kind: "user" }, "x"), true);
});

test("a memory edit needs a title and text within its limits", () => {
  assert.equal(model.utf8Bytes("aé😀"), 1 + 2 + 4);
  assert.equal(model.memoryEditProblem({ title: " ", body: "x" }), "Add a title to save.");
  assert.equal(model.memoryEditProblem({ title: "T", body: "\n" }), "Add some text to save.");
  assert.equal(model.memoryEditProblem({ title: "t".repeat(102), body: "x" }), "The title is 2 characters too long.");
  assert.equal(model.memoryEditProblem({ title: "T", body: "é".repeat(4097) }), "This memory is too long. Shorten it or split it in two.");
  assert.equal(model.memoryEditProblem({ title: "T", body: "é".repeat(4096) }), null);
  assert.equal(model.memoryTypeTitle({ type: "feedback" }), "Your preferences");
  const details = { kind: "fix", automatic: true, replaces: 2 };
  assert.equal(model.memoryTypeTitle({ type: "reference", project: details }), "Fixes");
  assert.deepEqual(model.groupMemories([{ name: "1", type: "reference", updated_at: "2026-12-01", project: details }]).map((group) => group.title), ["Fixes"]);
  assert.equal(model.projectMemorySource(details), "Koko saved this from a chat. It replaced 2 older versions.");
  const project = model.memoryScope("project", "p1");
  assert.equal(model.memoryChangeHits({ scope: { kind: "project", project_id: "p1" } }, project), true);
  assert.equal(model.memoryChangeHits({ scope: { kind: "project", project_id: "p2" } }, project), false);
  assert.equal(model.memoryEditProblem({ title: "Use pnpm", body: "" }, true), null);
});

const call = (id, input, output, patch = {}) => ({
  kind: "tool",
  id,
  turnId: "turn1",
  at: "2026-12-01T00:00:00Z",
  seq: Number(id.replace(/\D/g, "")) || 1,
  origin: "agent",
  call: { id, name: "mcp__koko__koko_memory", input },
  stream: "",
  output,
  isError: false,
  complete: true,
  ...patch,
});

test("receipts come from koko_memory writes and reads, once per entry", () => {
  const blocks = [
    call("c1", { action: "write", type: "feedback", name: "short" }, { content: [{ type: "text", text: JSON.stringify({ ok: true, scope: "pal", name: "feedback_short", title: "Short answers", action: "created" }) }] }),
    call("c2", { action: "read", name: "user_name" }, { scope: "user", name: "user_name", title: "Your name", body: "Ef" }),
    call("c3", { action: "read", name: "user_name" }, { unchanged: true, scope: "user", name: "user_name", title: "Your name" }),
    call("c4", { action: "read", name: "gone" }, "gone does not exist", { isError: true }),
    call("c5", { action: "search", query: "x" }, { count: 1, hits: [{ scope: "pal", name: "a", title: "A" }] }),
    call("c6", { action: "consolidate", name: "feedback_short" }, { ok: true, scope: "pal", name: "feedback_short", title: "Short, plain answers", action: "updated" }),
    { ...call("c7", { action: "write" }, null), complete: false },
    { ...call("c8", { action: "write" }, { ok: true, name: "x", title: "X" }), call: { id: "c8", name: "Write", input: {} } },
  ];
  const receipts = model.memoryReceipts(blocks);
  assert.deepEqual(receipts.remembered, [{ scope: "pal", name: "feedback_short", title: "Short, plain answers" }]);
  assert.deepEqual(receipts.reads, [{ scope: "user", name: "user_name", title: "Your name" }]);
  assert.equal(model.hasReceipts({ remembered: [], reads: [] }), false);
  assert.equal(model.readsLabel(1), "Read 1 memory");
  assert.equal(model.readsLabel(3), "Read 3 memories");
});

test("a settled turn with memory calls gets a receipts row under its reply", () => {
  const rows = createTurnRows("t1");
  const blocks = [
    { kind: "user", id: "u1", turnId: "turn1", at: "2026-12-01T00:00:00Z", seq: 1, message: { parts: [{ type: "text", text: "Remember I like tea" }] } },
    call("c2", { action: "write", type: "user", name: "tea" }, { ok: true, scope: "user", name: "user_tea", title: "Likes tea", action: "created" }),
    { kind: "assistant", id: "a3", turnId: "turn1", at: "2026-12-01T00:00:01Z", seq: 3, origin: "agent", messageId: "m1", segment: 0, text: "Noted.", thinking: "", complete: true },
    { kind: "turn_end", id: "e4", turnId: "turn1", at: "2026-12-01T00:00:02Z", seq: 4, stopReason: "completed", usage: {}, costUsd: null, durationMs: 1000, terminalMessageId: null, error: null },
  ];
  const kinds = rows(blocks, new Set()).map((row) => (row.kind === "block" ? row.block.kind : row.kind));
  const at = kinds.indexOf("memory");
  assert.ok(at > kinds.indexOf("assistant"), kinds.join());
  assert.ok(at < kinds.indexOf("turn_end"), kinds.join());
  const row = rows(blocks, new Set()).find((r) => r.kind === "memory");
  assert.deepEqual(row.receipts.remembered, [{ scope: "user", name: "user_tea", title: "Likes tea" }]);
});

test("a Pal chat composer speaks to the Pal", () => {
  assert.equal(model.palPlaceholder("Vega", false), "Message Vega…");
  assert.equal(model.palPlaceholder("  ", false), "Message your Pal…");
  assert.equal(model.palPlaceholder("Vega", true), "Ask for follow-up changes…");
});

test("a Pal chat hides the coding controls and animates Stop into Send", () => {
  const source = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const screen = source("app/thread/[id].tsx");
  assert.match(screen, /chatOnly=\{!!pal\}/);
  assert.match(screen, /onSteer=\{thread && !subagent && !pal &&/);
  assert.match(screen, /!pal && thread && threadRunning && \(\s*<ProjectContextRow/);
  assert.match(screen, /\{!pal && <InspectorColumn/);
  assert.match(source("src/features/ThreadHeader.tsx"), /\{!pal && <WorkspaceMenu/);
  const controls = source("src/features/ComposerControls.tsx");
  assert.match(controls, /if \(chatOnly\)/);
  assert.match(controls, /sendGlyphIn/);
  assert.match(controls, /sendGlyphOut/);
  const composer = source("src/features/Composer.tsx");
  assert.match(composer, /chatOnly \? \[\] : \[\{\s*title: "Workspace"/);
  assert.match(composer, /running && !chatOnly && \(/);
  // One action button in the trailing bar: Stop when empty, Send when typing.
  const trailingButtons = composer.match(/<SendButton\b/g) ?? [];
  assert.equal(trailingButtons.length, 1);
  // Stop remains reachable from the add menu while typing a draft.
  assert.match(composer, /chatOnly && running && onStop && !empty[\s\S]*title: stopping \? "Stopping…" : "Stop agent"/);
});
