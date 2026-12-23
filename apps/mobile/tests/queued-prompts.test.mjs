import assert from "node:assert/strict";
import test from "node:test";
import { queuedPreview } from "../../../packages/koko-client/src/composerTray.ts";

// The queued row title in QueuedPrompts: the shared preview words, then its
// detail, so a follow-up names the mentions it carries beside its words.
const rowText = (parts) => {
  const preview = queuedPreview({ parts });
  return preview.detail ? `${preview.text} ${preview.detail}` : preview.text;
};

test("a queued row shows mention labels beside the words", () => {
  assert.equal(
    rowText([
      { type: "text", text: "review this" },
      { type: "mention", name: "opus", path: "koko://model/opus", display_name: "Claude Opus" },
      { type: "file_mention", path: "src/a.ts" },
    ]),
    "review this @Claude Opus @src/a.ts",
  );
});

test("mention-only and text-only rows read as before", () => {
  assert.equal(rowText([{ type: "skill", name: "review", path: "/s" }]), "$review");
  assert.equal(rowText([{ type: "text", text: "just words" }]), "just words");
});
