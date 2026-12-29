import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

registerHooks({
  resolve(specifier, context, next) {
    const url =
      specifier.startsWith(".") && context.parentURL
        ? new URL(specifier, context.parentURL)
        : null;
    if (
      url?.protocol === "file:" &&
      !/\.[a-z]+$/i.test(url.pathname) &&
      existsSync(fileURLToPath(url) + ".ts")
    ) {
      return { shortCircuit: true, url: url.href + ".ts" };
    }
    return next(specifier, context);
  },
});

const draft = await import("../src/state/composerDraftModel.ts");
const { inlineTextRuns, partTokenKind } = await import("../src/state/inlineMessage.ts");
const { createTurnRows } = await import("../src/state/turnRows.ts");
const {
  buildStructuredTextParts,
  createComposerMentionReference,
  extractPalMentions,
} = await import("../../../packages/koko-client/src/composerTokens.ts");
const {
  activePalConsultations,
  applyEvent,
  emptyThreadState,
  groupTurns,
  threadPalParticipants,
} = await import("../../../packages/koko-client/src/transcript.ts");
const { FEATURE_THREAD_PAL_MENTIONS } = await import("../../../packages/koko-client/src/types.ts");
const { palMentionPart, parseKokoMention } = await import("../../../packages/koko-client/src/userInput.ts");

test("parseMentionQuery handles pal/pals prefixes only when supported", () => {
  assert.deepEqual(draft.parseMentionQuery("pal:rev", true), { kind: "pal", term: "rev" });
  assert.deepEqual(draft.parseMentionQuery("pals: arch ", true), { kind: "pal", term: "arch" });
  assert.deepEqual(draft.parseMentionQuery("pal:rev", false), { kind: null, term: "pal:rev" });
  assert.deepEqual(draft.parseMentionQuery("note:login", false), { kind: "note", term: "login" });
  assert.deepEqual(draft.parseMentionQuery("task:ADE-12", true), { kind: "task", term: "ADE-12" });
  assert.deepEqual(draft.parseMentionQuery("thread:auth", true), { kind: "thread", term: "auth" });
  assert.deepEqual(draft.parseMentionQuery("reviewer", true), { kind: null, term: "reviewer" });
});

test("canUsePalMentions gates on daemon feature and thread kind", () => {
  assert.equal(
    draft.canUsePalMentions({ features: [FEATURE_THREAD_PAL_MENTIONS], isPalThread: false }),
    true,
  );
  assert.equal(draft.canUsePalMentions({ features: [], isPalThread: false }), false);
  assert.equal(draft.canUsePalMentions({ features: undefined, isPalThread: false }), false);
  assert.equal(
    draft.canUsePalMentions({ features: [FEATURE_THREAD_PAL_MENTIONS], isPalThread: true }),
    false,
  );
  assert.equal(
    draft.canUsePalMentions({
      features: [FEATURE_THREAD_PAL_MENTIONS],
      isPalThread: false,
      chatOnly: true,
    }),
    false,
  );
});

test("recordRecentPalIds keeps newest first, deduplicates, and caps length", () => {
  assert.deepEqual(draft.recordRecentPalIds(["a", "b", "c"], ["b", "d", " "]), [
    "b",
    "d",
    "a",
    "c",
  ]);
  assert.deepEqual(draft.recordRecentPalIds(["a", "b"], ["c", "d"], 3), ["c", "d", "a"]);
});

test("Pal mention draft chips stay synced with text outside fenced code blocks", () => {
  const reviewer = palMentionPart({ id: "pal-1", name: "Reviewer" });
  const architect = palMentionPart({ id: "pal-2", name: "Architect" });
  const ref1 = createComposerMentionReference(reviewer, []);
  const ref2 = createComposerMentionReference(architect, [ref1]);
  const text = `Check with ${ref1.token} and ${ref2.token}`;

  const chips = draft.activePalMentionChips(text, [ref1, ref2]);
  assert.deepEqual(
    chips.map((c) => ({ palId: c.palId, displayName: c.displayName, token: c.token })),
    [
      { palId: "pal-1", displayName: "Reviewer", token: '@"Reviewer"' },
      { palId: "pal-2", displayName: "Architect", token: '@"Architect"' },
    ],
  );

  // Mentions only inside fenced code blocks do not become active chips.
  const fenced = "```\n" + ref1.token + "\n```";
  assert.deepEqual(draft.activePalMentionChips(fenced, [ref1]), []);

  // Stripping a token removes the single adjacent gap cleanly.
  assert.equal(draft.stripMentionToken(text, ref1.token), `Check with and ${ref2.token}`);
  assert.equal(draft.stripMentionToken(`${ref1.token} hello`, ref1.token), "hello");
});

test("Pal mention drafts serialize and restore safely across reloads", () => {
  const reviewer = palMentionPart({ id: "pal-1", name: "Reviewer" });
  const architect = palMentionPart({ id: "pal-2", name: "Architect" });
  const ref1 = createComposerMentionReference(reviewer, []);
  const ref2 = createComposerMentionReference(architect, [ref1]);

  const saved = draft.serializePalMentionDraft(`Ask ${ref1.token} please`, [ref1, ref2]);
  assert.ok(saved);
  assert.deepEqual(saved.parts, [reviewer]);

  const raw = draft.serializePalDraftStore({ t1: saved });
  const restored = draft.parsePalDraftStore(raw);
  assert.deepEqual(restored.t1?.text, `Ask ${ref1.token} please`);
  assert.deepEqual(restored.t1?.parts, [reviewer]);

  // Invalid entries and non-pal mentions are dropped; corrupt JSON returns empty object.
  assert.deepEqual(draft.parsePalDraftStore("{not json"), {});
  assert.deepEqual(
    draft.parsePalDraftStore(
      JSON.stringify({
        t1: {
          text: "hi",
          parts: [
            { type: "mention", name: "Note", path: "koko://note/n1" },
            { type: "text", text: "nope" },
          ],
        },
      }),
    ),
    {},
  );
});

test("extractPalMentions extracts only structured mentions outside code fences and drives direct send/stop rules", () => {
  const reviewer = palMentionPart({ id: "pal-1", name: "Reviewer" });
  const ref1 = createComposerMentionReference(reviewer, []);
  assert.deepEqual(parseKokoMention(reviewer.path), { kind: "pal", id: "pal-1" });

  const parts = buildStructuredTextParts(
    `${ref1.token} check this, not @PlainText, not \`\`\`\n${ref1.token}\n\`\`\``,
    new Set(),
    [],
    [],
    [],
    [ref1],
  );
  const extracted = extractPalMentions([...parts, reviewer]);
  assert.deepEqual(extracted, [{ pal_id: "pal-1", display_name: "Reviewer" }]);

  assert.equal(
    draft.shouldDirectSendWithPals({ chatOnly: false, supported: true, parts }),
    true,
  );
  assert.equal(
    draft.shouldDirectSendWithPals({ chatOnly: true, supported: true, parts }),
    false,
  );
  assert.equal(
    draft.shouldDirectSendWithPals({ chatOnly: false, supported: false, parts }),
    false,
  );
  assert.equal(
    draft.shouldDirectSendWithPals({
      chatOnly: false,
      supported: true,
      parts: [{ type: "text", text: "@Reviewer plain text" }],
    }),
    false,
  );

  assert.equal(
    draft.shouldStopConsultationsWhenIdle({ running: false, activeConsultationCount: 2 }),
    true,
  );
  assert.equal(
    draft.shouldStopConsultationsWhenIdle({ running: true, activeConsultationCount: 2 }),
    false,
  );
  assert.equal(
    draft.shouldStopConsultationsWhenIdle({ running: false, activeConsultationCount: 0 }),
    false,
  );
});

test("inlineMessage recognizes koko://pal mentions and prefers live Pal names", () => {
  const part = palMentionPart({ id: "pal-1", name: "Old Name" });
  assert.equal(partTokenKind(part), "pal");

  const withLive = inlineTextRuns([part, { type: "text", text: " check" }], [part], new Map([["pal-1", "New Name"]]));
  assert.equal(withLive[0].kind, "pal");
  assert.equal(withLive[0].label, "New Name");

  const fallback = inlineTextRuns([part], [part], new Map());
  assert.equal(fallback[0].kind, "pal");
  assert.equal(fallback[0].label, "Old Name");
});

test("turnRows and selectors render Pal-only and concurrent multi-Pal consultations accurately", () => {
  let state = emptyThreadState();
  const base = { thread_id: "t1", turn_id: "m1" };
  state = applyEvent(state, {
    ...base,
    seq: 1,
    at: "2026-12-28T10:00:00Z",
    kind: "pal_mention_sent",
    message_id: "m1",
    message: { parts: [palMentionPart({ id: "pal-1", name: "Reviewer" }), palMentionPart({ id: "pal-2", name: "Docs" })] },
    pal_mentions: [
      { pal_id: "pal-1", display_name: "Reviewer" },
      { pal_id: "pal-2", display_name: "Docs" },
    ],
  });
  state = applyEvent(state, {
    ...base,
    seq: 2,
    at: "2026-12-28T10:00:01Z",
    kind: "pal_consultation_started",
    consultation_id: "c1",
    source_message_id: "m1",
    pal_id: "pal-1",
    pal_name: "Reviewer",
    lane_thread_id: "lane-1",
  });
  state = applyEvent(state, {
    ...base,
    seq: 3,
    at: "2026-12-28T10:00:02Z",
    kind: "pal_consultation_started",
    consultation_id: "c2",
    source_message_id: "m1",
    pal_id: "pal-2",
    pal_name: "Docs",
    lane_thread_id: "lane-2",
  });
  state = applyEvent(state, {
    ...base,
    seq: 4,
    at: "2026-12-28T10:00:03Z",
    kind: "pal_consultation_delta",
    consultation_id: "c1",
    pal_id: "pal-1",
    text_delta: "Looks good.",
  });
  state = applyEvent(state, {
    ...base,
    seq: 5,
    at: "2026-12-28T10:00:04Z",
    kind: "pal_consultation_completed",
    consultation_id: "c1",
    pal_id: "pal-1",
    status: "stopped",
    text: "",
  });

  // Pal-only turn must NOT mark primary turn as running.
  const groups = groupTurns(state.blocks);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].running, false);
  assert.equal(groups[0].consultations?.length, 2);

  // Only c2 is still running.
  const active = activePalConsultations(state.blocks);
  assert.deepEqual(active.map((c) => c.consultationId), ["c2"]);

  // Participants include both Pals with accurate active flags.
  const participants = threadPalParticipants(state.blocks);
  assert.deepEqual(
    participants.map((p) => ({ id: p.palId, active: p.active, count: p.count })),
    [
      { id: "pal-1", active: false, count: 1 },
      { id: "pal-2", active: true, count: 1 },
    ],
  );

  // turnRows renders user followed by both consultations in seq order, no turn_end.
  const project = createTurnRows("t1");
  const rows = project(state.blocks, new Set());
  assert.deepEqual(
    rows.map((r) => (r.kind === "block" ? r.block.kind : r.kind)),
    ["user", "pal_consultation", "pal_consultation"],
  );
  // Stopped consultation keeps its partial text.
  assert.equal(rows[1].block.status, "stopped");
  assert.equal(rows[1].block.text, "Looks good.");
});
