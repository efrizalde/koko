import assert from "node:assert/strict";
import test from "node:test";
import {
  appendDraftAttachments,
  assembleMessageParts,
  attachmentMentionRows,
  attachmentReferences,
  mergeRestoredDraftAttachments,
  restoreDraftAttachments,
  restoreUploadLabels,
} from "../src/state/attachmentMentions.ts";
import {
  buildStructuredTextParts,
  structuredSegments,
} from "../../../packages/koko-client/src/composerTokens.ts";

const image = (id, name = `${id}.png`) => ({
  type: "attachment",
  asset_id: id,
  name,
  media_type: "image/png",
  size: 1,
});
const file = (id, name = `${id}.pdf`) => ({
  type: "attachment",
  asset_id: id,
  name,
  media_type: "application/pdf",
  size: 1,
});

/** Send the way the composer does: structured text plus the head order. */
function send(draft, text) {
  const references = attachmentReferences(draft);
  const structured = buildStructuredTextParts(text, new Set(), [], [], references);
  return assembleMessageParts(draft, structured, text, references);
}

test("labels are stable: removing the first attachment never renumbers the second", () => {
  let draft = appendDraftAttachments([], [image("a"), image("b"), file("c")]);
  assert.deepEqual(draft.map((entry) => entry.label), ["image1", "image2", "file1"]);
  draft = draft.filter((entry) => entry.part.asset_id !== "a");
  assert.deepEqual(draft.map((entry) => entry.label), ["image2", "file1"]);
  // A later attachment takes the freed label only because it is free, and
  // the survivors keep theirs; labels the upload queue holds are avoided.
  draft = appendDraftAttachments(draft, [image("d")], ["image3"]);
  assert.deepEqual(draft.map((entry) => entry.label), ["image2", "file1", "image1"]);
  // A name decides when the picker reported no usable media type.
  const unnamed = appendDraftAttachments([], [
    { type: "attachment", asset_id: "e", name: "shot.jfif", media_type: "application/octet-stream", size: 1 },
    { type: "attachment", asset_id: "f", name: "voice.m4a", media_type: "application/octet-stream", size: 1 },
  ]);
  assert.deepEqual(unnamed.map((entry) => entry.label), ["image1", "audio1"]);
});

test("restored upload labels survive a remount; missing or duplicated ones are replaced in order", () => {
  assert.deepEqual(
    restoreUploadLabels([
      { name: "a.png", mediaType: "image/png", label: "image2" },
      { name: "b.png", mediaType: "image/png" },
      { name: "c.pdf", mediaType: "application/pdf", label: "image2" },
      { name: "d.pdf", mediaType: "application/pdf", label: "bogus" },
    ]),
    ["image2", "image1", "file1", "file2"],
  );
});

test("the @ menu lists attachment labels first, with the attachment name, filtered by the query", () => {
  const mentions = [
    { label: "image1", name: "before.png", mediaType: "image/png" },
    { label: "image2", name: "after.png", mediaType: "image/png" },
    { label: "file1", name: "notes.pdf", mediaType: "application/pdf" },
  ];
  const matching = (query) => (searchable) =>
    !query || searchable.toLowerCase().includes(query.toLowerCase());
  assert.deepEqual(attachmentMentionRows(mentions, matching("")).map((row) => row.label), [
    "image1",
    "image2",
    "file1",
  ]);
  assert.deepEqual(attachmentMentionRows(mentions, matching("image2")), [
    { label: "image2", name: "after.png", mediaType: "image/png" },
  ]);
  assert.deepEqual(attachmentMentionRows(mentions, matching("notes")).map((row) => row.label), ["file1"]);
  assert.deepEqual(attachmentMentionRows(mentions, matching("missing")), []);
});

test("typing @image2 sends the second image after that mention; the first stays at the head", () => {
  const draft = appendDraftAttachments([], [image("a"), image("b")]);
  const parts = send(draft, "compare this with @image2 please");
  assert.deepEqual(
    parts.map((part) => (part.type === "attachment" ? part.asset_id : part.text)),
    ["a", "compare this with @image2", "b", " please"],
  );
  // The token highlights in the composer exactly where it will send.
  const segments = structuredSegments(
    "compare this with @image2 please",
    new Set(),
    [],
    [],
    attachmentReferences(draft),
  );
  assert.deepEqual(
    segments.filter((segment) => segment.kind === "token").map((segment) => segment.text),
    ["@image2"],
  );
  // A later mention of the same label stays text; the file rides once.
  const twice = send(draft, "@image2 and again @image2");
  assert.deepEqual(
    twice.filter((part) => part.type === "attachment").map((part) => part.asset_id),
    ["a", "b"],
  );
});

test("unmentioned attachments still send, at the head, in draft order", () => {
  const draft = appendDraftAttachments([], [image("a"), file("c"), image("b")]);
  assert.deepEqual(
    send(draft, "no mentions here").map((part) =>
      part.type === "attachment" ? part.asset_id : part.text,
    ),
    ["a", "c", "b", "no mentions here"],
  );
  assert.deepEqual(
    send(draft, "").map((part) => part.asset_id),
    ["a", "c", "b"],
  );
  // A label-shaped word with no attachment behind it stays plain text and
  // does not pull an unmentioned attachment out of the head.
  assert.deepEqual(
    send(draft, "see @image9").map((part) =>
      part.type === "attachment" ? part.asset_id : part.text,
    ),
    ["a", "c", "b", "see @image9"],
  );
});

test("a duplicated label never loses an attachment on send", () => {
  const draft = [
    { part: image("a"), label: "image1" },
    { part: image("b"), label: "image1" },
  ];
  assert.deepEqual(
    send(draft, "see @image1").filter((part) => part.type === "attachment").map((part) => part.asset_id),
    ["b", "a"],
  );
});

test("an edited message gets its mentioned labels back; unmentioned ones take the next free label", () => {
  // Sent order: unmentioned image1 at the head, image2 after its token.
  const restored = restoreDraftAttachments(
    [image("a"), image("b")],
    "compare this with @image2 please",
  );
  assert.deepEqual(restored.map((entry) => entry.label), ["image1", "image2"]);
  // Restored from a sent message: borrowed from the original thread, so
  // removing one drops only the draft reference. A fresh pick is not.
  assert.deepEqual(restored.map((entry) => entry.borrowed), [true, true]);
  assert.deepEqual(
    appendDraftAttachments([], [image("fresh")]).map((entry) => entry.borrowed),
    [undefined],
  );
  // Only image2 was ever in the draft (image1 removed before sending).
  const only = restoreDraftAttachments([image("b")], "look at @image2");
  assert.deepEqual(only.map((entry) => entry.label), ["image2"]);
  assert.deepEqual(
    send(only, "look at @image2").map((part) =>
      part.type === "attachment" ? part.asset_id : part.text,
    ),
    ["look at @image2", "b"],
  );
  // A token of the wrong kind never claims an attachment.
  const mismatched = restoreDraftAttachments([file("c")], "see @image1");
  assert.deepEqual(mismatched.map((entry) => entry.label), ["file1"]);
});

test("editing a failed message keeps attachments already in the draft", () => {
  const existing = appendDraftAttachments([], [image("mine")]);
  const merged = mergeRestoredDraftAttachments(
    existing,
    [image("a"), image("b")],
    "compare this with @image2 please",
  );
  // The drafted photo stays with its label; the edited message's mentioned
  // image keeps @image2 and its unmentioned one takes the next free label.
  assert.deepEqual(
    merged.map((entry) => [entry.part.asset_id, entry.label]),
    [["mine", "image1"], ["a", "image3"], ["b", "image2"]],
  );
  assert.deepEqual(
    send(merged, "mine @image1\n\ncompare this with @image2 please")
      .filter((part) => part.type === "attachment")
      .map((part) => part.asset_id),
    ["a", "mine", "b"],
  );
  // A label the draft already holds is never handed out again, and an
  // attachment already drafted is not restored twice.
  const held = appendDraftAttachments([], [image("x"), image("b")]);
  const again = mergeRestoredDraftAttachments(held, [image("b"), image("c")], "look at @image2");
  assert.deepEqual(
    again.map((entry) => [entry.part.asset_id, entry.label]),
    [["x", "image1"], ["b", "image2"], ["c", "image3"]],
  );
});

test("a mention hugged by fullwidth punctuation keeps its label on restore", () => {
  // The shared token builder places a mention directly after fullwidth
  // punctuation or inside fullwidth brackets, with no space. Editing that
  // message must give the attachment its label back, not the next free one.
  for (const text of ["見て。@image2。", "（@image2）", "@image2、次"]) {
    const restored = restoreDraftAttachments([image("b")], text);
    assert.deepEqual(restored.map((entry) => entry.label), ["image2"], text);
  }
});
