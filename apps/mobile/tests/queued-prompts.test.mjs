import assert from "node:assert/strict";
import test from "node:test";
import { queuedPreview, queuedRowTitle } from "../../../packages/koko-client/src/composerTray.ts";

// The queued row title in QueuedPrompts: the shared preview words, then its
// detail, so a follow-up names the mentions it carries beside its words.
const rowText = (parts) => queuedRowTitle(queuedPreview({ parts }));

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

// The title clips at three lines: a long prompt caps its words so the model,
// skill and file labels still land inside the clip instead of past it.
test("a long prompt caps its words and keeps its labels", () => {
  const title = rowText([
    { type: "text", text: "please go through every queued follow-up row on both platforms and check the truncation order in narrow widths and paused states" },
    { type: "mention", name: "opus", path: "koko://model/opus", display_name: "Claude Opus" },
    { type: "skill", name: "review", path: "/s" },
    { type: "file_mention", path: "apps/gpuix/src/requests/ComposerTray.tsx" },
  ]);
  assert.ok(title.length <= 90, `title is ${title.length} characters: ${title}`);
  assert.ok(title.includes("…"), title);
  assert.ok(title.endsWith("@Claude Opus $review @…/requests/ComposerTray.tsx"), title);
});
