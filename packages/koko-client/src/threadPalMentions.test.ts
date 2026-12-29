import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildStructuredTextParts,
  createComposerMentionReference,
  extractPalMentions,
} from "./composerTokens.ts";
import { rankMentionPals, supportsThreadPalMentions } from "./pals.ts";
import {
  activePalConsultations,
  applyEvent,
  createTurnGrouper,
  emptyThreadState,
  groupTurns,
  seedFromGet,
  threadPalParticipants,
  type ThreadState,
} from "./transcript.ts";
import {
  FEATURE_THREAD_PAL_MENTIONS,
  type Pal,
  type Thread,
  type ThreadEvent,
} from "./types.ts";
import { PAL_MENTION_PREFIX, palMentionPart, palMentionPath, parseKokoMention } from "./userInput.ts";

function makePal(id: string, patch: Partial<Pal> = {}, profile: Partial<Pal["profile"]> = {}): Pal {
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

function makeThread(id = "thread-1"): Thread {
  return {
    id,
    title: "Main thread",
    status: "active",
    last_seq: 0,
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
  } as Thread;
}

test("palMentionPart and parseKokoMention round-trip without affecting other kinds", () => {
  const part = palMentionPart({ id: "pal-reviewer", name: "  Code   Reviewer  " });
  assert.deepEqual(part, {
    type: "mention",
    name: "Code Reviewer",
    path: `${PAL_MENTION_PREFIX}pal-reviewer`,
    display_name: "Code Reviewer",
  });
  assert.equal(palMentionPath("pal-reviewer"), "koko://pal/pal-reviewer");
  assert.deepEqual(parseKokoMention(part.path), { kind: "pal", id: "pal-reviewer" });
  assert.equal(parseKokoMention("koko://pal/   "), null);
  assert.deepEqual(parseKokoMention("koko://note/n1"), { kind: "note", id: "n1" });
});

test("extractPalMentions deduplicates, ignores plain @mentions, and ignores fenced code blocks", () => {
  const reviewer = palMentionPart({ id: "p-rev", name: "Reviewer" });
  const coach = palMentionPart({ id: "p-coach", name: "Coach" });
  const revRef = createComposerMentionReference(reviewer, []);
  const coachRef = createComposerMentionReference(coach, [revRef]);

  // Plain text @Reviewer is never extracted
  const plainParts = buildStructuredTextParts("hey @Reviewer check this", new Set(), []);
  assert.deepEqual(extractPalMentions(plainParts), []);

  // Duplicate structured mention keeps first-appearance order
  const text = `${revRef.token} and ${coachRef.token} and ${revRef.token} again, plus @Reviewer`;
  const parts = buildStructuredTextParts(text, new Set(), [], [], [], [revRef, coachRef]);
  assert.deepEqual(extractPalMentions(parts), [
    { pal_id: "p-rev", display_name: "Reviewer" },
    { pal_id: "p-coach", display_name: "Coach" },
  ]);

  // Mention inside a fenced code block is ignored
  const fenced = `\`\`\`\n${revRef.token}\n\`\`\``;
  const fencedParts = buildStructuredTextParts(fenced, new Set(), [], [], [], [revRef]);
  assert.deepEqual(extractPalMentions(fencedParts), []);
});

test("supportsThreadPalMentions checks the exact feature flag", () => {
  assert.equal(supportsThreadPalMentions(undefined), false);
  assert.equal(supportsThreadPalMentions([]), false);
  assert.equal(supportsThreadPalMentions(["thread.goal.v1"]), false);
  assert.equal(supportsThreadPalMentions([FEATURE_THREAD_PAL_MENTIONS]), true);
});

test("rankMentionPals ranks name over description, boosts recents on ties, and filters inactive Pals", () => {
  const pals = [
    makePal("inactive-archived", { status: "archived" }, { name: "Code Archivist" }),
    makePal("inactive-deleting", { status: "deleting" }, { name: "Code Deleter" }),
    makePal("inactive-paused", { status: "paused" }, { name: "Code Pauser" }),
    makePal("hidden-active", { hidden: true }, { name: "Code Hidden" }),
    makePal("desc-word", {}, { name: "Alpha", description: "Reviews code carefully" }),
    makePal("name-sub", {}, { name: "Mycodehelper", description: "" }),
    makePal("name-word", {}, { name: "Senior Code", description: "" }),
    makePal("name-prefix", {}, { name: "Coder", description: "" }),
    makePal("name-exact", {}, { name: "Code", description: "" }),
    makePal("desc-sub", {}, { name: "Beta", description: "Decodes things" }),
    makePal("name-fuzzy", {}, { name: "C_o_d_e_r", description: "" }),
  ];

  // Hidden active Pal appears when searching by name; inactive Pals never appear
  // "Code Hidden" and "Coder" tie at prefix score 1, so alphabetical tie-breaker orders "Code Hidden" first.
  assert.deepEqual(
    rankMentionPals(pals, "code").map((p) => p.id),
    ["name-exact", "hidden-active", "name-prefix", "name-word", "desc-word", "name-sub", "desc-sub", "name-fuzzy"],
  );

  // Empty query hides hidden Pals and orders by recency -> pinned -> activity -> name
  const tiePals = [
    makePal("p-alpha", { last_activity_at: "2026-12-02T00:00:00Z" }, { name: "Alpha" }),
    makePal("p-beta", { last_activity_at: "2026-12-05T00:00:00Z" }, { name: "Beta" }),
    makePal("p-pinned", { pinned: true, last_activity_at: "2026-12-01T00:00:00Z" }, { name: "Pinned" }),
    makePal("p-recent", { last_activity_at: "2026-12-01T00:00:00Z" }, { name: "Recent" }),
    makePal("p-hidden", { hidden: true }, { name: "Hidden" }),
    makePal("p-gamma", { last_activity_at: "2026-12-02T00:00:00Z" }, { name: "Gamma" }),
  ];
  assert.deepEqual(
    rankMentionPals(tiePals, "", ["p-recent"]).map((p) => p.id),
    ["p-recent", "p-pinned", "p-beta", "p-alpha", "p-gamma"],
  );
  assert.deepEqual(
    rankMentionPals(tiePals, "", ["p-recent"], 2).map((p) => p.id),
    ["p-recent", "p-pinned"],
  );
});

test("transcript folds concurrent Pal consultations, tool upserts, stop/fail states, and keeps primary turn idle", () => {
  let state: ThreadState = emptyThreadState();
  const thread = makeThread();
  const push = (ev: ThreadEvent) => {
    state = applyEvent(state, ev);
  };

  push({
    seq: 1,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:00Z",
    kind: "pal_mention_sent",
    message_id: "m1",
    message: { parts: [{ type: "text", text: "Review this diff" }] },
    pal_mentions: [
      { pal_id: "pal-a", display_name: "Ada" },
      { pal_id: "pal-b", display_name: "Bob" },
    ],
  });
  // Duplicate pal_mention_sent is idempotent
  push({
    seq: 2,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:00Z",
    kind: "pal_mention_sent",
    message_id: "m1",
    message: { parts: [{ type: "text", text: "Review this diff" }] },
    pal_mentions: [{ pal_id: "pal-a", display_name: "Ada" }],
  });

  push({
    seq: 3,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:01Z",
    kind: "pal_consultation_started",
    consultation_id: "c-a",
    source_message_id: "m1",
    pal_id: "pal-a",
    pal_name: "Ada",
    pal_avatar: { kind: "emoji", emoji: "🦉" },
    pal_hue: 210,
    lane_thread_id: "lane-a",
  });
  push({
    seq: 4,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:01Z",
    kind: "pal_consultation_started",
    consultation_id: "c-b",
    source_message_id: "m1",
    pal_id: "pal-b",
    pal_name: "Bob",
    lane_thread_id: "lane-b",
  });

  // Interleaved deltas and tool activity upsert
  push({
    seq: 5,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:02Z",
    kind: "pal_consultation_delta",
    consultation_id: "c-a",
    pal_id: "pal-a",
    text_delta: "Looks ",
    tool_activity: { id: "tool-1", name: "read", summary: "Reading a.ts", completed: false },
  });
  push({
    seq: 6,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:02Z",
    kind: "pal_consultation_delta",
    consultation_id: "c-b",
    pal_id: "pal-b",
    text_delta: "Partial ",
  });
  push({
    seq: 7,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:03Z",
    kind: "pal_consultation_delta",
    consultation_id: "c-a",
    pal_id: "pal-a",
    text_delta: "clean.",
    tool_activity: { id: "tool-1", name: "read", summary: "Read a.ts", completed: true },
  });

  assert.equal(activePalConsultations(state.blocks).length, 2);
  const grouper = createTurnGrouper();
  const midGroups = grouper(state.blocks);
  assert.equal(midGroups.length, 1);
  assert.equal(midGroups[0]!.running, false);
  assert.equal(midGroups[0]!.consultations?.length, 2);
  assert.equal(midGroups[0]!.consultations![0]!.text, "Looks clean.");
  assert.deepEqual(midGroups[0]!.consultations![0]!.tools, [
    { id: "tool-1", name: "read", summary: "Read a.ts", completed: true },
  ]);

  // Complete Ada, stop Bob with empty final text (preserves accumulated text)
  push({
    seq: 8,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:04Z",
    kind: "pal_consultation_completed",
    consultation_id: "c-a",
    pal_id: "pal-a",
    status: "completed",
    text: "Looks clean.",
    duration_ms: 3000,
  });
  push({
    seq: 9,
    thread_id: thread.id,
    turn_id: "m1",
    at: "2026-12-28T10:00:05Z",
    kind: "pal_consultation_completed",
    consultation_id: "c-b",
    pal_id: "pal-b",
    status: "stopped",
    text: "",
    duration_ms: 4000,
  });

  // Second consultation with Ada that fails
  push({
    seq: 10,
    thread_id: thread.id,
    turn_id: "m2",
    at: "2026-12-28T10:01:00Z",
    kind: "pal_consultation_started",
    consultation_id: "c-a2",
    source_message_id: "m2",
    pal_id: "pal-a",
    pal_name: "Ada",
    lane_thread_id: "lane-a",
  });
  push({
    seq: 11,
    thread_id: thread.id,
    turn_id: "m2",
    at: "2026-12-28T10:01:02Z",
    kind: "pal_consultation_completed",
    consultation_id: "c-a2",
    pal_id: "pal-a",
    status: "failed",
    text: "",
    error: "Provider timed out",
    duration_ms: 2000,
  });

  assert.equal(activePalConsultations(state.blocks).length, 0);
  const finalGroups = grouper(state.blocks);
  assert.equal(finalGroups[0]!.running, false);
  const cA = finalGroups[0]!.consultations![0]!;
  const cB = finalGroups[0]!.consultations![1]!;
  assert.equal(cA.status, "completed");
  assert.equal(cA.durationMs, 3000);
  assert.equal(cB.status, "stopped");
  assert.equal(cB.text, "Partial ");
  const cA2 = finalGroups[1]!.consultations![0]!;
  assert.equal(cA2.status, "failed");
  assert.equal(cA2.error, "Provider timed out");

  assert.deepEqual(threadPalParticipants(state.blocks), [
    {
      palId: "pal-a",
      palName: "Ada",
      palAvatar: null,
      palHue: null,
      lastAt: "2026-12-28T10:01:00Z",
      active: false,
      count: 2,
    },
    {
      palId: "pal-b",
      palName: "Bob",
      palAvatar: null,
      palHue: null,
      lastAt: "2026-12-28T10:00:01Z",
      active: false,
      count: 1,
    },
  ]);

  // Seed from hydrated transcript entries
  const seeded = seedFromGet({
    thread: { ...thread, last_seq: 11 },
    transcript: [
      {
        role: "user",
        id: "m1",
        turn_id: "m1",
        seq: 1,
        at: "2026-12-28T10:00:00Z",
        message: { parts: [{ type: "text", text: "Review this diff" }] },
        pal_mentions: [{ pal_id: "pal-a", display_name: "Ada" }],
      },
      {
        role: "pal_consultation",
        id: "c-a",
        source_message_id: "m1",
        turn_id: "m1",
        seq: 3,
        at: "2026-12-28T10:00:01Z",
        pal_id: "pal-a",
        pal_name: "Ada",
        lane_thread_id: "lane-a",
        text: "Looks clean.",
        status: "completed",
        duration_ms: 3000,
      },
    ],
    pending_approvals: [],
  });
  const seededGroups = groupTurns(seeded.blocks);
  assert.equal(seededGroups[0]!.running, false);
  assert.equal(seededGroups[0]!.consultations![0]!.text, "Looks clean.");
});
