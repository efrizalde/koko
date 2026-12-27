import assert from "node:assert/strict";
import { test } from "node:test";
import type { PalDraft as GeneratedPalDraft } from "./types.ts";
import { EMPTY_PAL_DRAFT } from "./pals.ts";
import {
  applyGeneratedDraft,
  learnedSkillLabel,
  learningRunOutcome,
  palCreateParamsWithDraft,
  palSkillReceipts,
  skillOfPath,
} from "./palLearning.ts";

const draft: GeneratedPalDraft = {
  draft_id: "d1",
  expires_at: "2026-12-19T11:00:00Z",
  name: "Atlas",
  description: "I find sources.",
  background: "A calm researcher.",
  conversation_style: "Short replies.",
  soul: "A calm researcher.\n\nShort replies.\n\nCurrent profile:\nAtlas\nI find sources.",
  avatar: { kind: "emoji", emoji: "🗺️" },
  skills: [{ slug: "cite", name: "Cite", description: "When quoting", steps: "1. Link" }],
};

test("a draft fills the fields the user has not changed", () => {
  const form = { ...EMPTY_PAL_DRAFT, name: "Mine" };
  const next = applyGeneratedDraft(form, new Set(["name"]), draft);
  assert.equal(next.name, "Mine");
  assert.equal(next.description, "I find sources.");
  assert.deepEqual(next.avatar, { kind: "emoji", emoji: "🗺️" });
  assert.equal(next.soul, draft.soul);
});

test("creating with a draft sends its id and lets the daemon compose an unchanged soul", () => {
  const form = applyGeneratedDraft(EMPTY_PAL_DRAFT, new Set(), draft);
  const params = palCreateParamsWithDraft(form, draft);
  assert.equal(params.draft_id, "d1");
  assert.equal(params.soul, undefined);
  assert.equal(params.name, "Atlas");
  const edited = palCreateParamsWithDraft({ ...form, soul: "My own soul" }, draft);
  assert.equal(edited.soul, "My own soul");
  assert.equal(palCreateParamsWithDraft(form, null).draft_id, undefined);
});

const home = "/data/pals/abc";
const call = (name: string, input: unknown, extra: Partial<{ isError: boolean; complete: boolean }> = {}) => ({
  name,
  input,
  isError: false,
  complete: true,
  ...extra,
});

test("skill paths are folders under the Pal's skills", () => {
  assert.equal(skillOfPath("/data/pals/abc/skills/cite/SKILL.md", home), "cite");
  assert.equal(skillOfPath("/data/pals/abc/skills/cite/refs/a.md", home), "cite");
  assert.equal(skillOfPath("C:\\data\\pals\\abc\\skills\\cite\\SKILL.md", "C:\\data\\pals\\abc"), "cite");
  assert.equal(skillOfPath("/data/pals/abc/skills/SKILL.md", home), null);
  assert.equal(skillOfPath("/data/pals/abc/memories/x.md", home), null);
  assert.equal(skillOfPath("/data/pals/other/skills/cite/SKILL.md", home), null);
  assert.equal(skillOfPath("/data/pals/abc/skills/.tmp/SKILL.md", home), null);
});

test("a turn's file writes become Learned skill receipts", () => {
  const receipts = palSkillReceipts(
    [
      call("Write", { file_path: "/data/pals/abc/skills/cite/SKILL.md", content: "---" }),
      call("Edit", { file_path: "/data/pals/abc/skills/cite/SKILL.md" }),
      call("mcp__acp__Edit", JSON.stringify({ file_path: "/data/pals/abc/skills/plan/SKILL.md" })),
      call("edit", { path: "/data/pals/abc/skills/review/SKILL.md" }),
      call("file_change", { changes: [{ path: "/data/pals/abc/skills/new/SKILL.md", kind: { type: "add" } }, { path: "/data/pals/abc/skills/gone/SKILL.md", kind: { type: "delete" } }] }),
      call("apply_patch", { input: "*** Begin Patch\n*** Update File: /data/pals/abc/skills/tidy/SKILL.md\n@@\n*** End Patch" }),
      call("Write", { file_path: "/data/pals/abc/skills/failed/SKILL.md" }, { isError: true }),
      call("Write", { file_path: "/data/pals/abc/skills/running/SKILL.md" }, { complete: false }),
      call("Write", { file_path: "/tmp/notes.md" }),
      call("koko_memory", { action: "write" }),
    ],
    home,
  );
  assert.deepEqual(receipts, [
    { name: "cite", action: "created" },
    { name: "plan", action: "updated" },
    { name: "review", action: "updated" },
    { name: "new", action: "created" },
    { name: "tidy", action: "updated" },
  ]);
  assert.equal(learnedSkillLabel(receipts[0]), "Learned skill: cite");
  assert.deepEqual(palSkillReceipts([call("Write", { file_path: "/data/pals/abc/skills/cite/SKILL.md" })], null), []);
});

test("the last review reads in plain words", () => {
  const run = { job: "review" as const, started_at: "2026-12-19T03:30:00Z", outcome: "updated" as const };
  assert.equal(learningRunOutcome(run), "Updated memories or skills");
  assert.equal(learningRunOutcome({ ...run, outcome: "no_changes" }), "Nothing to change");
  assert.equal(learningRunOutcome({ ...run, outcome: "failed" }), "Did not finish");
  assert.equal(learningRunOutcome({ ...run, outcome: "running" }), "Running now");
});

test("a Pal's marks leave its learning review conversation out", async () => {
  const { palThreads, palThreadIds } = await import("./pals.ts");
  const pal = { canonical_thread_id: "c", thread_ids: ["c", "side", "review"], review_thread_id: "review" } as unknown as import("./types.ts").Pal;
  assert.deepEqual(palThreads(pal), ["c", "side"]);
  assert.ok(palThreadIds([pal]).has("review"), "still kept out of the chat list");
});
