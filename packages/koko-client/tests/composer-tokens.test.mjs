import assert from "node:assert/strict";
import test from "node:test";
import { buildStructuredTextParts, nextAttachmentLabel, nextPastedLabel } from "../src/composerTokens.ts";

const attachment = (id) => ({ type: "attachment", asset_id: id, name: `${id}.png`, media_type: "image/png", size: 1 });

test("a mentioned attachment rides right after its first inline label", () => {
  const references = [
    { token: "@image1", part: attachment("a") },
    { token: "@image2", part: attachment("b") },
  ];
  const pasted = { type: "attachment", asset_id: "p", name: "pasted-text.txt", media_type: "text/plain", size: 8 };
  assert.deepEqual(buildStructuredTextParts("explain @pasted1 please", new Set(), [], [], [{ token: "@pasted1", part: pasted }]), [
    { type: "text", text: "explain @pasted1" },
    pasted,
    { type: "text", text: " please" },
  ]);
  const parts = buildStructuredTextParts("use @image1 as bg, @image2 as logo; keep @image1 soft. not @image10", new Set(), [], [], references);
  assert.deepEqual(parts, [
    { type: "text", text: "use @image1" },
    attachment("a"),
    { type: "text", text: " as bg, @image2" },
    attachment("b"),
    { type: "text", text: " as logo; keep @image1 soft. not @image10" },
  ]);
});

test("attachment labels fill the first free number per kind", () => {
  assert.equal(nextAttachmentLabel("image/png", ["image1", "image3"]), "image2");
  assert.equal(nextAttachmentLabel("application/pdf", ["image1"]), "file1");
  assert.equal(nextPastedLabel(["pasted1", "pasted3"]), "pasted2");
  assert.equal(nextPastedLabel([]), "pasted1");
});

import { createComposerMentionReference, structuredSegments } from "../src/composerTokens.ts";
import { noteMentionPart, parseKokoMention, taskMentionPart } from "../src/userInput.ts";

test("note and task chips round-trip as mention parts", () => {
  const note = createComposerMentionReference(noteMentionPart({ id: "n1", title: "Login  plan" }), []);
  const task = createComposerMentionReference(taskMentionPart({ id: "t1", key: "ADE-14", title: "Fix login" }), [note]);
  assert.equal(note.token, '@"Login plan"');
  assert.equal(task.token, '@"ADE-14 Fix login"');
  const text = `see ${note.token} and ${task.token}, then ship`;
  assert.deepEqual(buildStructuredTextParts(text, new Set(), [], [], [], [note, task]), [
    { type: "text", text: "see " },
    { type: "mention", name: "Login plan", path: "koko://note/n1", display_name: "Login plan" },
    { type: "text", text: " and " },
    { type: "mention", name: "Fix login", path: "koko://task/t1", display_name: "ADE-14 Fix login" },
    { type: "text", text: ", then ship" },
  ]);
  assert.deepEqual(structuredSegments(text, new Set(), [], [], [], [note, task]).map((segment) => segment.kind), ["text", "token", "text", "token", "text"]);
  assert.deepEqual(parseKokoMention("koko://task/t1"), { kind: "task", id: "t1" });
  assert.deepEqual(parseKokoMention("koko://task/t1"), { kind: "task", id: "t1" });
  assert.deepEqual(parseKokoMention("koko://computer"), { kind: "computer" });
  assert.equal(parseKokoMention("plugin://x"), null);
});

test("a mention never reuses a token another pick already shows", () => {
  const thread = { token: '@"Release"', part: { type: "thread_reference", thread_id: "th1", title: "Release" } };
  const first = createComposerMentionReference(noteMentionPart({ id: "n1", title: "Release" }), [], [thread.token]);
  assert.equal(first.token, '@"Release (2)"');
  assert.equal(createComposerMentionReference(noteMentionPart({ id: "n1", title: "Renamed" }), [first]), first);
  const parts = buildStructuredTextParts(`${thread.token} ${first.token}`, new Set(), [], [thread], [], [first]);
  assert.deepEqual(parts.map((part) => part.type), ["thread_reference", "text", "mention"]);
});

test("legacy secret and anchor chips remain readable", async () => {
  const { parseComposerChip, anchorMentionPart } = await import("../src/userInput.ts");
  assert.deepEqual(parseComposerChip("koko://secret/TOKEN?file=.env.local"), { kind: "secret", key: "TOKEN", file: ".env.local" });
  const anchor = anchorMentionPart("Button", { selector: "button" });
  assert.deepEqual(parseComposerChip(anchor.path.replace("koko://", "koko://")), { kind: "anchor", payload: { selector: "button" } });
});

import { createComposerPullReference, formatPullReference, partToken, pullReferenceIdentity, pullReferencePart } from "../src/composerTokens.ts";
import { modelMentionPart, projectMentionPart } from "../src/userInput.ts";

const pr = (number, repo = "app", title = "Fix login") => ({
  number,
  title,
  url: `https://github.com/acme/${repo}/pull/${number}`,
  state: "OPEN",
  head: "fix",
  base: "main",
  is_draft: false,
  author: "ana",
  updated_at: "2026-12-11T00:00:00Z",
});

test("a picked pull request sends as its structured part", () => {
  const part = pullReferencePart(pr(42), "project-one");
  assert.deepEqual(part, {
    type: "pull_request_reference",
    owner: "acme",
    repo: "app",
    number: 42,
    url: "https://github.com/acme/app/pull/42",
    title: "Fix login",
    project_id: "project-one",
  });
  const reference = createComposerPullReference(part, []);
  assert.equal(reference.token, "#42");
  assert.equal(partToken(part), "#42");
  assert.deepEqual(buildStructuredTextParts("please review #42 today", new Set(), [], [], [], [], [reference]), [
    { type: "text", text: "please review " },
    part,
    { type: "text", text: " today" },
  ]);
  // A sentence-final period stays text.
  assert.deepEqual(buildStructuredTextParts("see #42.", new Set(), [], [], [], [], [reference]).map((p) => p.type), ["text", "pull_request_reference", "text"]);
  // Typed but never picked: plain text, never silently converted.
  assert.deepEqual(buildStructuredTextParts("see #42", new Set(), []), [{ type: "text", text: "see #42" }]);
  assert.deepEqual(buildStructuredTextParts("color #42f", new Set(), [], [], [], [], [reference]), [{ type: "text", text: "color #42f" }]);
});

test("a second repository's same number reads with its repository", () => {
  const first = createComposerPullReference(pullReferencePart(pr(42, "app")), []);
  const second = createComposerPullReference(pullReferencePart(pr(42, "web")), [first]);
  assert.equal(second.token, "#42 · web");
  assert.equal(createComposerPullReference(pullReferencePart(pr(42, "app", "Renamed")), [first, second]), first);
  const parts = buildStructuredTextParts("compare #42 with #42 · web", new Set(), [], [], [], [], [first, second]);
  assert.deepEqual(parts.filter((p) => p.type === "pull_request_reference").map(pullReferenceIdentity), ["acme/app#42", "acme/web#42"]);
  // Two registrations fighting over one token stay plain text.
  const conflicting = { token: "#42", part: pullReferencePart(pr(42, "web")) };
  assert.deepEqual(buildStructuredTextParts("#42", new Set(), [], [], [], [], [first, conflicting]), [{ type: "text", text: "#42" }]);
  assert.equal(formatPullReference(pullReferencePart(pr(7)), "app"), "#7 · app");
});

test("project and model mentions round-trip as mention parts", () => {
  const project = createComposerMentionReference(projectMentionPart({ id: "p2", name: "Web" }), []);
  assert.equal(project.token, '@"Web"');
  const model = createComposerMentionReference(
    modelMentionPart({ kind: "codex", instance: "default", model: "openai/gpt-5", label: "GPT-5 · Codex" }),
    [project],
  );
  assert.equal(model.token, '@"GPT-5 · Codex"');
  assert.equal(model.part.path, "koko://model/codex/default/openai%2Fgpt-5");
  const parts = buildStructuredTextParts(`ask ${model.token} about ${project.token}`, new Set(), [], [], [], [project, model]);
  assert.deepEqual(parts.map((p) => p.type), ["text", "mention", "text", "mention"]);
  assert.deepEqual(parseKokoMention(model.part.path), {
    kind: "model",
    reference: { kind: "codex", instance: "default", model: "openai/gpt-5" },
  });
  assert.deepEqual(parseKokoMention("koko://project/p2"), { kind: "project", id: "p2" });
  assert.equal(parseKokoMention("koko://model/codex/default"), null);
  assert.equal(parseKokoMention("koko://model//default/gpt"), null);
});

import {
  chipInsertionEdit,
  convertTypedSlashSkills,
  fencedCodeRanges,
  hasTypedSlashCandidate,
} from "../src/composerTokens.ts";

const skill = { name: "review", path: "/skills/review/SKILL.md", scope: "user", enabled: true };

test("tokens inside a fenced block send as one literal text part", () => {
  const text = "look:\n```ts\n@some/path $review @image1\n```";
  const parts = buildStructuredTextParts(
    text,
    new Set(["some/path"]),
    [skill],
    [],
    [{ token: "@image1", part: attachment("a") }],
  );
  assert.deepEqual(parts, [{ type: "text", text }]);
  assert.deepEqual(
    structuredSegments(text, new Set(["some/path"]), [skill]).map((segment) => segment.kind),
    ["text"],
  );
});

test("tokens after a closing fence are recognized again, tilde and info fences included", () => {
  const text = "~~~md\n@some/path\n~~~\n@some/path and $review";
  const parts = buildStructuredTextParts(text, new Set(["some/path"]), [skill]);
  assert.deepEqual(parts.map((part) => part.type), ["text", "file_mention", "text", "skill"]);
  assert.equal(parts[0].text, "~~~md\n@some/path\n~~~\n");
});

test("an unclosed fence runs to the end of the input", () => {
  const text = "before @some/path\n```\n@some/path $review";
  const parts = buildStructuredTextParts(text, new Set(["some/path"]), [skill]);
  assert.deepEqual(parts.map((part) => part.type), ["text", "file_mention", "text"]);
  assert.equal(parts[2].text, "\n```\n@some/path $review");
  assert.deepEqual(fencedCodeRanges(text), [{ start: 18, end: text.length, closed: false, marker: "```" }]);
});

test("a shorter run does not close a longer fence, and inline code keeps its behavior", () => {
  const text = "````\n```\n@some/path\n````\n`@some/path`";
  const parts = buildStructuredTextParts(text, new Set(["some/path"]), []);
  // Inside the fence: literal. Inline code spans keep their current behavior (a backtick is no token boundary).
  assert.deepEqual(parts, [{ type: "text", text }]);
});

test("a skill followed by a closing bracket or quote is recognized", () => {
  for (const text of ["($review)", "[$review]", '"$review"', "'$review'", "“$review”"]) {
    const parts = buildStructuredTextParts(text, new Set(), [skill]);
    assert.deepEqual(parts.map((part) => part.type), ["text", "skill", "text"], text);
  }
});

test("a skill after full-width punctuation or a CJK bracket is recognized", () => {
  for (const text of ["你好，$review。", "你好。$review，谢谢", "（$review）", "「$review」"]) {
    const parts = buildStructuredTextParts(text, new Set(), [skill]);
    assert.deepEqual(parts.map((part) => part.type), ["text", "skill", "text"], text);
  }
});

test("a mention and a pull reference after full-width punctuation are recognized", () => {
  const note = createComposerMentionReference(noteMentionPart({ id: "n1", title: "Login plan" }), []);
  const pull = createComposerPullReference(pullReferencePart(pr(42)), []);
  const mention = buildStructuredTextParts(`你好，${note.token}。`, new Set(), [], [], [], [note]);
  assert.deepEqual(mention.map((part) => part.type), ["text", "mention", "text"]);
  const reference = buildStructuredTextParts(`你好。${pull.token}，谢谢`, new Set(), [], [], [], [], [pull]);
  assert.deepEqual(reference.map((part) => part.type), ["text", "pull_request_reference", "text"]);
});

test("a typed slash skill inside a fence stays code", () => {
  const parts = [{ type: "text", text: "```\n/review\n```\n/review" }];
  assert.deepEqual(convertTypedSlashSkills(parts, [skill]).map((part) => part.type), ["text", "skill"]);
  assert.equal(hasTypedSlashCandidate("```\n/review\n```"), false);
  assert.equal(hasTypedSlashCandidate("(/review)"), true);
});

test("picking a chip inside a fence inserts it after the closing fence", () => {
  const text = "```ts\nconst x = @qu\n```\nafter";
  const start = text.indexOf("@qu");
  const edit = chipInsertionEdit(text, start, start + 3, "@some/path ");
  const next = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
  assert.equal(next, "```ts\nconst x = \n```\n@some/path \nafter");
});

test("picking a chip directly after a closing fence opens a new line", () => {
  const text = "```\ncode\n```";
  const edit = chipInsertionEdit(text, text.length, text.length, "$review ");
  assert.equal(text.slice(0, edit.start) + edit.replacement + text.slice(edit.end), "```\ncode\n```\n$review ");
  // A trigger typed on the closing fence's own line moves with it.
  const typed = "```\ncode\n``` @qu";
  const move = chipInsertionEdit(typed, typed.indexOf("@qu"), typed.length, "@some/path ");
  assert.equal(typed.slice(0, move.start) + move.replacement + typed.slice(move.end), "```\ncode\n```\n@some/path ");
  // A caret on the line after the fence is ordinary prose.
  assert.equal(chipInsertionEdit("```\ncode\n```\n", 13, 13, "$review "), null);
});

test("picking a chip inside an unclosed fence closes it first", () => {
  const text = "~~~\ncode @qu";
  const start = text.indexOf("@qu");
  const edit = chipInsertionEdit(text, start, text.length, "@some/path ");
  assert.equal(text.slice(0, edit.start) + edit.replacement + text.slice(edit.end), "~~~\ncode \n~~~\n@some/path ");
});
