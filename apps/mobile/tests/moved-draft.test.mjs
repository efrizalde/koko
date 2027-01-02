// A thread that finishes moving to another machine keeps its unsent draft:
// the snapshot carries once per move to the continued thread and merges
// beside a draft already there, quote chips carry from their store, and a
// staged upload detaches whole for the continued thread's queue.
import assert from "node:assert/strict";
import test from "node:test";
import {
  adoptedDraftOperation,
  carryMovedDraft,
  draftSnapshotHasContent,
  hasMovedDraft,
  holdStaleMovedAttachments,
  mergeMovedDraft,
  takeMovedDraft,
} from "../src/state/movedDraftModel.ts";
import {
  addQuoteToDraft,
  carryQuoteChips,
  makeQuoteChip,
  quoteChipsFor,
} from "../src/state/quoteChipsModel.ts";
import { AttachmentUploadQueue } from "../src/state/attachmentUploadsModel.ts";

const attachment = (asset_id, name = `${asset_id}.png`) => ({
  part: { type: "attachment", asset_id, name, media_type: "image/png", size: 3 },
  label: "image1",
});
const paste = (id, at) => ({ id, name: "pasted-text.txt", text: "long", bytes: 4, lines: 1, at });
const draft = (over = {}) => ({
  fromThreadId: "thread-1",
  text: "half a thought",
  attachments: [],
  foldedPastes: [],
  selectedParts: [],
  staleAttachments: [],
  ...over,
});

test("a moved draft is held for the continued thread and taken once", () => {
  assert.equal(carryMovedDraft("thread-2", "op-1", draft()), true);
  // A replayed list or a remounted composer cannot carry the same move twice.
  assert.equal(carryMovedDraft("thread-2", "op-1", draft({ text: "again" })), false);
  assert.equal(hasMovedDraft("thread-2"), true);
  assert.equal(takeMovedDraft("thread-2")?.text, "half a thought");
  assert.equal(takeMovedDraft("thread-2"), undefined);
});

test("merging beside a draft already there keeps both", () => {
  const held = {
    text: "already typing here",
    attachments: [attachment("asset-2")],
    foldedPastes: [paste("paste-1", 0)],
    selectedParts: [],
  };
  const merged = mergeMovedDraft(
    held,
    draft({
      text: "typed before the move",
      attachments: [attachment("asset-1"), attachment("asset-2")],
      foldedPastes: [paste("paste-2", 5)],
    }),
  );
  assert.equal(merged.text, "already typing here\n\ntyped before the move");
  assert.deepEqual(
    merged.attachments.map((entry) => entry.part.asset_id),
    ["asset-2", "asset-1"],
  );
  // The carried paste re-anchors after the held text and the blank line.
  assert.deepEqual(
    merged.foldedPastes.map((entry) => [entry.id, entry.at]),
    [["paste-1", 0], ["paste-2", "already typing here".length + 2 + 5]],
  );
});

test("a carried attachment repeated in the moved draft merges once", () => {
  const merged = mergeMovedDraft(
    { text: "", attachments: [], foldedPastes: [], selectedParts: [] },
    draft({ attachments: [attachment("asset-1"), attachment("asset-1")] }),
  );
  assert.deepEqual(
    merged.attachments.map((entry) => entry.part.asset_id),
    ["asset-1"],
  );
});

test("an attachment that could not move machines is held to be named", () => {
  holdStaleMovedAttachments("thread-3", "thread-1", [attachment("asset-9", "notes.pdf")]);
  const held = takeMovedDraft("thread-3");
  assert.equal(held?.text, "");
  assert.deepEqual(
    held?.staleAttachments.map((entry) => entry.part.name),
    ["notes.pdf"],
  );
});

test("quote chips carry to the continued thread, merged beside chips already there", () => {
  const chip = (messageId) =>
    makeQuoteChip(`words ${messageId}`, {
      threadId: "thread-1",
      seq: 1,
      messageId,
      turnId: "turn-1",
      role: "assistant",
    });
  addQuoteToDraft("thread-1", chip("m1"));
  addQuoteToDraft("thread-2", chip("m2"));
  assert.equal(carryQuoteChips("thread-1", "thread-2"), true);
  assert.deepEqual(quoteChipsFor("thread-1"), []);
  assert.deepEqual(
    quoteChipsFor("thread-2").map((entry) => entry.sourceMessageId),
    ["m2", "m1"],
  );
  // A replay finds nothing under the old id.
  assert.equal(carryQuoteChips("thread-1", "thread-2"), false);
});

test("carried quote chips stop at the draft cap, held chips first", () => {
  const chip = (messageId) =>
    makeQuoteChip(`words ${messageId}`, {
      threadId: "thread-4",
      seq: 1,
      messageId,
      turnId: "turn-1",
      role: "assistant",
    });
  for (let i = 0; i < 7; i++) addQuoteToDraft("thread-5", chip(`held-${i}`));
  for (let i = 0; i < 3; i++) addQuoteToDraft("thread-4", chip(`carried-${i}`));
  assert.equal(carryQuoteChips("thread-4", "thread-5"), true);
  assert.deepEqual(quoteChipsFor("thread-4"), []);
  assert.deepEqual(
    quoteChipsFor("thread-5").map((entry) => entry.sourceMessageId),
    ["held-0", "held-1", "held-2", "held-3", "held-4", "held-5", "held-6", "carried-0"],
    "the merged draft holds the cap, not every chip from both drafts",
  );
});

test("a staged upload detaches whole, staged copy kept for the receiving queue", async () => {
  const cleaned = [];
  const queue = new AttachmentUploadQueue({
    concurrency: 1,
    run: () => new Promise(() => {}),
    cleanup: (entry, reason) => cleaned.push(`${entry.id}:${reason}`),
  });
  queue.add("a", { name: "a.png" });
  queue.add("b", { name: "b.png" });
  const detached = queue.detach("a");
  assert.equal(detached?.meta.name, "a.png");
  assert.deepEqual(queue.entries().map((entry) => entry.id), ["b"]);
  assert.deepEqual(cleaned, []);
  assert.equal(queue.detach("missing"), undefined);
});

test("an adopted chat draft carries attachments, pastes and selected parts once (#558)", () => {
  const snapshot = {
    text: "and check this file",
    attachments: [attachment("asset-adopted")],
    foldedPastes: [paste("paste-adopted", 4)],
    selectedParts: [{ type: "mention", name: "notes", path: "notes.md" }],
  };
  assert.equal(draftSnapshotHasContent(snapshot), true);
  assert.equal(
    draftSnapshotHasContent({ text: "  ", attachments: [], foldedPastes: [], selectedParts: [] }),
    false,
  );
  const operation = adoptedDraftOperation("thread-old", "thread-adopted");
  assert.equal(
    carryMovedDraft("thread-adopted", operation, {
      fromThreadId: "thread-old",
      ...snapshot,
      staleAttachments: [],
    }),
    true,
  );
  assert.equal(
    carryMovedDraft("thread-adopted", operation, {
      fromThreadId: "thread-old",
      ...snapshot,
      staleAttachments: [],
    }),
    false,
    "a remounted page cannot carry the adopted draft twice",
  );
  const held = takeMovedDraft("thread-adopted");
  assert.equal(held?.text, "and check this file");
  assert.deepEqual(held?.attachments.map((entry) => entry.part.asset_id), ["asset-adopted"]);
  assert.deepEqual(held?.foldedPastes.map((entry) => entry.id), ["paste-adopted"]);
  assert.deepEqual(held?.selectedParts.map((part) => part.name), ["notes"]);
});
