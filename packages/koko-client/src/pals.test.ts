import assert from "node:assert/strict";
import { test } from "node:test";
import type { Pal, PalPreset, ProjectMemoryKind } from "./types.ts";
import {
  EMPTY_PAL_DRAFT,
  applyPalPreset,
  changedPalFields,
  charCounter,
  groupMemoryEntries,
  isPalMemoryTool,
  memoryPreview,
  memoryScopeKey,
  palCreateParams,
  palDraftProblems,
  palForThread,
  palForm,
  palHue,
  palInitial,
  palMark,
  palMemoryReceipts,
  palSections,
  palThreadIds,
  palThreads,
  palUpdateParams,
  readMemoriesLabel,
  rebasePalForm,
  sameMemoryScope,
} from "./pals.ts";

function pal(id: string, patch: Partial<Pal> = {}, profile: Partial<Pal["profile"]> = {}): Pal {
  return {
    id,
    version: 1,
    status: "active",
    home_dir: `/home/me/.koko/pals/${id}`,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    ...patch,
    profile: {
      name: id,
      description: "",
      avatar: { kind: "emoji", emoji: "🙂" },
      soul: "",
      user_context: "",
      system_prompt: "",
      capabilities: { memory: true, tasks: true, automations: false, own_skills: false, model: {} },
      ...profile,
    },
  };
}

test("the sidebar lists pinned Pals as tiles in creation order and the rest newest first", () => {
  const sections = palSections([
    pal("old", { last_activity_at: "2026-12-02T00:00:00Z" }),
    pal("new", { last_activity_at: "2026-12-10T00:00:00Z" }),
    pal("pin-b", { pinned: true, created_at: "2026-12-05T00:00:00Z" }),
    pal("pin-a", { pinned: true, created_at: "2026-12-03T00:00:00Z" }),
    pal("hidden", { hidden: true }, { name: "Zed" }),
    pal("hidden2", { hidden: true }, { name: "Amy" }),
    pal("gone", { status: "deleting" }),
  ]);
  assert.deepEqual(sections.tiles.map((p) => p.id), ["pin-a", "pin-b"]);
  assert.deepEqual(sections.rows.map((p) => p.id), ["new", "old"]);
  assert.deepEqual(sections.hidden.map((p) => p.id), ["hidden2", "hidden"]);
});

test("every thread of every Pal, hidden ones too, is kept out of the thread lists", () => {
  const pals = [pal("a", { canonical_thread_id: "t1", thread_ids: ["t1", "t2"] }), pal("b", { hidden: true, thread_ids: ["t3"] })];
  assert.deepEqual([...palThreadIds(pals)].sort(), ["t1", "t2", "t3"]);
  assert.equal(palForThread(pals, "t2")?.id, "a");
  assert.equal(palForThread(pals, "t9"), undefined);
});

test("consultation lanes stay hidden from ordinary lists but excluded from a Pal's personal threads", () => {
  const a = pal("a", {
    canonical_thread_id: "t-main",
    thread_ids: ["t-main", "t-side", "t-review", "t-consult-1"],
    review_thread_id: "t-review",
    consultation_thread_ids: ["t-consult-1"],
  });
  assert.deepEqual([...palThreadIds([a])].sort(), ["t-consult-1", "t-main", "t-review", "t-side"]);
  assert.deepEqual(palThreads(a), ["t-main", "t-side"]);
});

test("waiting for you beats a problem, and a problem beats unread and paused", () => {
  const base = { status: "active" as const, waiting: false, working: false, unread: false };
  assert.equal(palMark({ ...base, waiting: true, unread: true, status: "error" }), "waiting");
  assert.equal(palMark({ ...base, attention: { reason: "blocked", message: "", at: "" } }), "waiting");
  assert.equal(palMark({ ...base, status: "error", unread: true }), "error");
  assert.equal(palMark({ ...base, attention: { reason: "auth", message: "Sign in", at: "" } }), "error");
  assert.equal(palMark({ ...base, working: true, unread: true }), "working");
  assert.equal(palMark({ ...base, unread: true, status: "paused" }), "unread");
  assert.equal(palMark({ ...base, status: "paused" }), "paused");
  assert.equal(palMark(base), "none");
});

test("avatars fall back to a stable initial and hue", () => {
  assert.equal(palInitial("  ada"), "A");
  assert.equal(palInitial(""), "P");
  assert.equal(palHue("x", 400), 40);
  assert.equal(palHue("x", -20), 340);
  assert.equal(palHue("same"), palHue("same"));
});

test("an update sends only the changed fields, never an image avatar", () => {
  const p = pal("a", {}, { name: "Ada", soul: "kind" });
  const base = palForm(p);
  assert.equal(palUpdateParams("a", 3, base, base), null);
  const edited = { ...base, soul: "kinder", avatar: { kind: "image" as const, revision: 2 } };
  assert.deepEqual(changedPalFields(base, edited), ["avatar", "soul"]);
  assert.deepEqual(palUpdateParams("a", 3, base, edited), { pal_id: "a", expected_version: 3, soul: "kinder" });
  const caps = { ...base, capabilities: { ...base.capabilities, model: { model: "opus", effort: null } } };
  assert.deepEqual(palUpdateParams("a", 3, base, caps)?.capabilities?.model, { model: "opus", effort: null });
});

test("a capabilities object read back in another key order is not a change", () => {
  const p = pal("a");
  const base = palForm(p);
  const reordered = { ...base, capabilities: { model: {}, own_skills: false, automations: false, tasks: true, memory: true } };
  assert.deepEqual(changedPalFields(base, reordered), []);
});

test("a version conflict keeps the user's edits and takes the other side's untouched fields", () => {
  const base = palForm(pal("a", {}, { name: "Ada", soul: "old", description: "old intro" }));
  const mine = { ...base, soul: "mine" };
  const theirs = { ...base, description: "their intro", soul: "theirs" };
  const rebased = rebasePalForm(base, mine, theirs);
  assert.equal(rebased.soul, "mine");
  assert.equal(rebased.description, "their intro");
});

test("a preset fills only the fields the user has not touched", () => {
  const preset: PalPreset = { id: "coach", name: "Coach", description: "Keeps you going", avatar: { kind: "preset", id: "coach" }, hue: 120, soul: "Encouraging." };
  const draft = { ...EMPTY_PAL_DRAFT, name: "Mine" };
  const filled = applyPalPreset(draft, new Set(["name"]), preset);
  assert.equal(filled.name, "Mine");
  assert.equal(filled.soul, "Encouraging.");
  assert.deepEqual(filled.avatar, { kind: "preset", id: "coach" });
  assert.equal(filled.hue, 120);
});

test("create names what is missing and what is too long", () => {
  assert.deepEqual(palDraftProblems(EMPTY_PAL_DRAFT), { name: "Add a name" });
  const long = palDraftProblems({ ...EMPTY_PAL_DRAFT, name: "Ada", soul: "x".repeat(12_001) });
  assert.equal(long.soul, "Personality is 12,001 of 12,000 characters");
  assert.equal(charCounter("héllo", 12_000), "5 / 12,000");
  assert.deepEqual(palCreateParams({ ...EMPTY_PAL_DRAFT, name: " Ada ", avatar: { kind: "image", revision: 0 } }), { name: "Ada" });
});

test("memories group About you, Preferences, Projects, References, newest first", () => {
  const groups = groupMemoryEntries([
    { name: "project_a", type: "project", updated_at: "2026-12-01" },
    { name: "user_b", type: "user", updated_at: "2026-12-01" },
    { name: "user_c", type: "user", updated_at: "2026-12-09" },
    { name: "digest_x", type: "digest", updated_at: "2026-12-09" },
  ]);
  assert.deepEqual(groups.map((g) => g.label), ["About you", "Projects"]);
  assert.deepEqual(groups[0]!.entries.map((e) => e.name), ["user_c", "user_b"]);
  assert.equal(memoryPreview({ description: "", body: "\n\n First line\nsecond" }), "First line");
});

test("a project's memories group by what they hold", () => {
  const entry = (name: string, kind: ProjectMemoryKind, type: string) => ({ name, type, updated_at: "2026-12-01", project: { kind, automatic: true, replaces: 0 } });
  const groups = groupMemoryEntries([entry("1", "goal", "project"), entry("2", "fix", "reference"), entry("3", "decision", "project"), entry("4", "preference", "feedback")]);
  assert.deepEqual(groups.map((g) => [g.label, g.entries.map((e) => e.name)]), [["Preferences", ["4"]], ["Decisions", ["3"]], ["Fixes", ["2"]], ["Finished work", ["1"]]]);
  assert.equal(memoryScopeKey({ kind: "project", project_id: "p1" }), "project:p1");
  assert.equal(sameMemoryScope({ kind: "project", project_id: "p1" }, { kind: "project", project_id: "p2" }), false);
});

test("memory tool names match under any harness spelling", () => {
  assert.equal(isPalMemoryTool("koko_memory"), true);
  assert.equal(isPalMemoryTool("mcp__koko__koko_memory"), true);
  assert.equal(isPalMemoryTool("koko_memory_extra"), false);
  assert.equal(isPalMemoryTool("notkoko_memory"), false);
  assert.equal(isPalMemoryTool("mcp__koko__koko_project_memory"), false);
});

test("receipts: writes say Remembered once per entry, reads collapse to a count", () => {
  const done = { isError: false, complete: true, name: "mcp__koko__koko_memory" };
  const receipts = palMemoryReceipts(
    [
      { ...done, input: { action: "write", type: "feedback", name: "short", title: "Short answers" }, output: [{ type: "text", text: JSON.stringify({ ok: true, scope: "pal", name: "feedback_short", title: "Short answers", action: "created" }) }] },
      { ...done, input: { action: "write", type: "feedback", name: "short", mode: "update" }, output: { ok: true, scope: "pal", name: "feedback_short", title: "Short answers", action: "updated" } },
      { ...done, input: { action: "write", type: "user", name: "lang" }, output: { ok: true, scope: "user", name: "user_lang", title: "Speaks Indonesian", action: "created" } },
      { ...done, input: JSON.stringify({ action: "read", name: "user_lang" }), output: { scope: "user", name: "user_lang", title: "Speaks Indonesian", body: "..." } },
      { ...done, input: { action: "search", query: "tea" }, output: { count: 2, hits: [{ scope: "user", name: "user_lang" }, { scope: "pal", name: "reference_tea" }] } },
      { ...done, input: { action: "list" }, output: { count: 3, entries: [{ scope: "pal", name: "reference_tea" }, { scope: "pal", name: "project_x" }, { scope: "user", name: "user_lang" }] } },
      { ...done, isError: true, input: { action: "write", name: "nope", title: "Nope" }, output: "refused" },
      { ...done, complete: false, input: { action: "read", name: "pending" }, output: null },
      { ...done, name: "koko_note_read", input: { action: "read", name: "x" }, output: {} },
    ],
    "pal-1",
  );
  assert.deepEqual(receipts.remembered, [
    { scope: { kind: "pal", pal_id: "pal-1" }, name: "feedback_short", title: "Short answers", action: "updated" },
    { scope: { kind: "user" }, name: "user_lang", title: "Speaks Indonesian", action: "created" },
  ]);
  assert.equal(receipts.read, 3);
  assert.equal(readMemoriesLabel(1), "Read 1 memory");
  assert.equal(readMemoriesLabel(3), "Read 3 memories");
});
