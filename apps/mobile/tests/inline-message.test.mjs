import assert from "node:assert/strict";
import test from "node:test";
import {
  inlineTextRuns,
  groupInlineParts,
  inlineTokenSources,
} from "../src/state/inlineMessage.ts";
import { insertComposerPart } from "../src/state/capabilities.ts";
import {
  buildStructuredTextParts,
  structuredSegments,
} from "../../../packages/koko-client/src/composerTokens.ts";
import { replacePromptText } from "../../../packages/koko-client/src/prompts.ts";
const skill = {
  type: "skill",
  name: "better-ui",
  path: "/skills/better-ui/SKILL.md",
};
const plugin = {
  type: "mention",
  name: "figma",
  display_name: "Figma Design",
  path: "/plugins/figma",
};
const file = { type: "file_mention", path: "src/My App.tsx" };
const threadReference = {
  type: "thread_reference",
  thread_id: "thread-123",
  title: "Release review",
  project_id: "project-1",
};
test("structured parts flow in one paragraph, retaining prose, spacing and markers", () => {
  const parts = [
    { type: "text", text: "Please use " },
    skill,
    { type: "text", text: " and " },
    plugin,
    { type: "text", text: ".\nKeep this paragraph." },
  ];
  const groups = groupInlineParts(
    parts.map((part, index) => ({ part, index })),
  );
  assert.equal(groups.length, 1);
  const runs = inlineTextRuns(parts);
  assert.equal(
    runs.map((r) => r.text).join(""),
    "Please use $better-ui and @Figma Design.\nKeep this paragraph.",
  );
  assert.deepEqual(
    runs.filter((r) => r.highlighted).map((r) => r.text),
    ["$better-ui", "@Figma Design"],
  );
  assert.equal(
    inlineTextRuns([skill, plugin, { type: "text", text: "continue" }])
      .map((r) => r.text)
      .join(""),
    "$better-ui @Figma Design continue",
  );
  const attachment = {
    type: "attachment",
    asset_id: "a",
    name: "log.txt",
    media_type: "text/plain",
    size: 1,
  };
  assert.deepEqual(
    groupInlineParts(
      [...parts, attachment, file].map((part, index) => ({ part, index })),
    ).map((g) => g.inline),
    [true, false, true],
  );
  assert.deepEqual(
    groupInlineParts(
      [
        { type: "text", text: "Compare with" },
        threadReference,
        { type: "text", text: "before changing it" },
      ].map((part, index) => ({ part, index })),
    ).map((group) => group.inline),
    [true, false, true],
  );
  assert.deepEqual(
    replacePromptText(
      { parts: [{ type: "text", text: "Old prompt" }, threadReference] },
      "Edited prompt",
    ).parts,
    [{ type: "text", text: "Edited prompt" }, threadReference],
  );
});
test("picker insertion replaces only the caret token and keeps its wire identity", () => {
  const text = "Please use $bet then keep the suffix";
  const caret = text.indexOf(" then");
  const next = insertComposerPart(text, { start: caret, end: caret }, skill);
  assert.equal(next.text, "Please use $better-ui then keep the suffix");
  assert.equal(next.caret, "Please use $better-ui ".length);
  const sources = inlineTokenSources([skill, plugin, file]);
  const value = "$better-ui, @Figma Design and @src/My App.tsx please";
  const parts = buildStructuredTextParts(
    value,
    sources.mentions,
    sources.skills,
  );
  assert.deepEqual(
    parts.filter((p) => p.type !== "text"),
    [skill, plugin, file],
  );
  assert.equal(
    structuredSegments(value, sources.mentions, sources.skills)
      .map((s) => s.text)
      .join(""),
    value,
  );
  assert.deepEqual(
    buildStructuredTextParts(
      "$unknown and email@example.com",
      sources.mentions,
      sources.skills,
    ),
    [{ type: "text", text: "$unknown and email@example.com" }],
  );
  assert.equal(
    insertComposerPart("before after", { start: 7, end: 12 }, plugin, false)
      .text,
    "before @Figma Design ",
  );
});

import { pickedToken, sameReference } from "../src/state/inlineMessage.ts";
import { modelMentionPart, projectMentionPart } from "../../../packages/koko-client/src/userInput.ts";
import { pullReferencePart } from "../../../packages/koko-client/src/composerTokens.ts";

test("picked thread, pull, project and model references send as their parts", () => {
  const pull = pullReferencePart(
    { number: 42, title: "Fix login", url: "https://github.com/acme/app/pull/42" },
    "project-1",
  );
  const project = projectMentionPart({ id: "p2", name: "Web" });
  const model = modelMentionPart({ kind: "codex", instance: "default", model: "gpt-5", label: "GPT-5" });
  const selected = [];
  let text = "";
  let caret = 0;
  for (const part of [threadReference, pull, project, model]) {
    const next = insertComposerPart(text, { start: caret, end: caret }, part, false, pickedToken(part, selected) ?? undefined);
    text = next.text;
    caret = next.caret;
    if (!selected.some((p) => sameReference(p, part))) selected.push(part);
  }
  assert.equal(text, '@"Release review" #42 @"Web" @"GPT-5" ');
  const sources = inlineTokenSources(selected);
  const parts = buildStructuredTextParts(
    text,
    sources.mentions,
    sources.skills,
    sources.threads,
    [],
    sources.mentionRefs,
    sources.pulls,
  );
  assert.deepEqual(
    parts.filter((p) => p.type !== "text").map((p) => p.type),
    ["thread_reference", "pull_request_reference", "mention", "mention"],
  );
  assert.equal(parts.find((p) => p.type === "pull_request_reference").number, 42);
  // A second repository's #42 gets its own token instead of retargeting.
  const other = pullReferencePart({ number: 42, title: "Other", url: "https://github.com/acme/web/pull/42" });
  assert.equal(pickedToken(other, selected), "#42 · web");
});

import { partTokenKind, partTokenLabel } from "../src/state/inlineMessage.ts";
import { noteMentionPart, taskMentionPart } from "../../../packages/koko-client/src/userInput.ts";

test("token runs carry the glyph kind and label without the marker", () => {
  const note = noteMentionPart({ id: "n1", title: "Release notes" });
  const task = taskMentionPart({ id: "t1", key: "ADE-14", title: "Fix login" });
  const pull = pullReferencePart(
    { number: 42, title: "Fix login", url: "https://github.com/acme/app/pull/42" },
    "project-1",
  );
  const runs = inlineTextRuns([
    { type: "text", text: "Use " },
    skill,
    { type: "text", text: " with " },
    plugin,
    { type: "text", text: ", " },
    note,
    { type: "text", text: " and " },
    task,
    { type: "text", text: " in " },
    file,
    { type: "text", text: " for " },
    pull,
    { type: "text", text: "." },
  ]);
  assert.deepEqual(
    runs.filter((r) => r.highlighted).map((r) => [r.kind, r.label]),
    [
      ["skill", "better-ui"],
      ["plugin", "Figma Design"],
      ["note", "Release notes"],
      ["task", "ADE-14 Fix login"],
      ["file", "src/My App.tsx"],
      ["pull", "#42"],
    ],
  );
  // Copy keeps the literal token text, marker included.
  assert.equal(
    runs.map((r) => r.text).join(""),
    "Use $better-ui with @Figma Design, @Release notes and @ADE-14 Fix login in @src/My App.tsx for #42.",
  );
  assert.equal(partTokenKind(threadReference), "thread");
  assert.equal(partTokenLabel(threadReference, '@"Release review"'), "Release review");
  assert.equal(
    partTokenKind({ type: "attachment", asset_id: "a", name: "shot.png", media_type: "image/png", size: 1 }),
    "photo",
  );
  assert.equal(
    partTokenKind({ type: "attachment", asset_id: "b", name: "log.txt", media_type: "text/plain", size: 1 }),
    "document",
  );
});

test("@image1 is a token only when the message carries attachments", () => {
  const image = {
    type: "attachment",
    asset_id: "a",
    name: "shot.png",
    media_type: "image/png",
    size: 1,
  };
  const text = [{ type: "text", text: "Compare @image1 with @file2, not email@image1 or @image1x." }];
  const withAttachments = inlineTextRuns(text, [...text, image]);
  assert.deepEqual(
    withAttachments.filter((r) => r.highlighted).map((r) => [r.kind, r.label, r.text]),
    [
      ["photo", "image1", "@image1"],
      ["document", "file2", "@file2"],
    ],
  );
  assert.equal(withAttachments.map((r) => r.text).join(""), text[0].text);
  // The same words without attachments stay plain text.
  const without = inlineTextRuns(text, text);
  assert.deepEqual(without, [{ text: text[0].text, highlighted: false }]);
  // An attachment riding in the parts themselves also counts.
  assert.equal(
    inlineTextRuns([...text, image]).filter((r) => r.highlighted).length,
    2,
  );
});

test("an attachment label hugged by full-width punctuation is still a token", () => {
  const image = {
    type: "attachment",
    asset_id: "a",
    name: "shot.png",
    media_type: "image/png",
    size: 1,
  };
  const text = [{ type: "text", text: "見て。@image1、（@file2）" }];
  const runs = inlineTextRuns(text, [...text, image]);
  assert.deepEqual(
    runs.filter((r) => r.highlighted).map((r) => [r.kind, r.label, r.text]),
    [
      ["photo", "image1", "@image1"],
      ["document", "file2", "@file2"],
    ],
  );
  assert.equal(runs.map((r) => r.text).join(""), text[0].text);
});
