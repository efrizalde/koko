// A send that waited on an upload must not clear a newer draft: only the
// exact sent snapshot leaves the composer when the send completes.
import assert from "node:assert/strict";
import test from "node:test";
import {
  clearSentText,
  failedSendTextRestore,
  hasNewerDraft,
  mergedAfterFailedSend,
  withoutSentItems,
} from "../src/state/composerDraftModel.ts";

const pasteKey = (paste) => paste.id;

test("an untouched draft still clears exactly as before", () => {
  assert.equal(clearSentText("ship it", "ship it"), "");
  const sent = [{ asset: "a" }];
  assert.deepEqual(withoutSentItems(sent, sent), []);
  assert.equal(
    hasNewerDraft(
      { text: "ship it", attachments: sent, foldedPastes: [], selectedParts: [] },
      { text: "ship it", attachments: sent, foldedPastes: [], selectedParts: [] },
      pasteKey,
    ),
    false,
  );
});

test("text typed while the upload waited survives the send completing", () => {
  assert.equal(clearSentText("ship it\n\nand this too", "ship it"), "ship it\n\nand this too");
  assert.equal(clearSentText("a fresh thought", "ship it"), "a fresh thought");
  assert.equal(
    hasNewerDraft(
      { text: "a fresh thought", attachments: [], foldedPastes: [], selectedParts: [] },
      { text: "ship it", attachments: [], foldedPastes: [], selectedParts: [] },
      pasteKey,
    ),
    true,
  );
});

test("an attachment-only newer draft survives an empty-text send", () => {
  const sentAttachment = { asset: "sent" };
  const newerAttachment = { asset: "newer" };
  // Same asset re-attached as a new draft entry is still a newer draft.
  const reattached = { asset: "sent" };
  assert.deepEqual(
    withoutSentItems([sentAttachment, newerAttachment, reattached], [sentAttachment]),
    [newerAttachment, reattached],
  );
  assert.equal(clearSentText("", ""), "");
  assert.equal(
    hasNewerDraft(
      { text: "", attachments: [newerAttachment], foldedPastes: [], selectedParts: [] },
      { text: "", attachments: [sentAttachment], foldedPastes: [], selectedParts: [] },
      pasteKey,
    ),
    true,
  );
});

test("folded pastes clear by id, so a re-anchored sent paste still leaves", () => {
  const sent = [{ id: "p1", at: 0 }];
  const reanchored = { id: "p1", at: 12 };
  const newer = { id: "p2", at: 20 };
  assert.deepEqual(withoutSentItems([reanchored, newer], sent, pasteKey), [newer]);
});

test("a failed send returns its text beside a newer draft, never over it", () => {
  assert.deepEqual(failedSendTextRestore("", "ship it"), { text: "ship it", sentPasteShift: 0 });
  assert.deepEqual(failedSendTextRestore("ship it", "ship it"), { text: "ship it", sentPasteShift: 0 });
  assert.deepEqual(failedSendTextRestore("ship it\n\nmore", "ship it"), {
    text: "ship it\n\nmore",
    sentPasteShift: 0,
  });
  assert.deepEqual(failedSendTextRestore("a fresh thought", "ship it"), {
    text: "a fresh thought\n\nship it",
    sentPasteShift: "a fresh thought".length + 2,
  });
  // The sent words inside a longer word are a different draft, not a copy
  // already held: the failed text still comes back.
  assert.deepEqual(failedSendTextRestore("yesterday plan", "yes"), {
    text: "yesterday plan\n\nyes",
    sentPasteShift: "yesterday plan".length + 2,
  });
  assert.deepEqual(failedSendTextRestore("ship itchy", "ship it"), {
    text: "ship itchy\n\nship it",
    sentPasteShift: "ship itchy".length + 2,
  });
  // An edited draft that still holds the sent words whole is not duplicated.
  assert.deepEqual(failedSendTextRestore("ship it please", "ship it"), {
    text: "ship it please",
    sentPasteShift: 0,
  });
  const sentAttachment = { asset: "sent" };
  const newerAttachment = { asset: "newer" };
  assert.deepEqual(mergedAfterFailedSend([newerAttachment], [sentAttachment]), [
    newerAttachment,
    sentAttachment,
  ]);
  assert.deepEqual(mergedAfterFailedSend([sentAttachment], [sentAttachment]), [sentAttachment]);
});
