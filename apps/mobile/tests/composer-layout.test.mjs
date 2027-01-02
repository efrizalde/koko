import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  attachmentChipMaxWidth,
  chipFileName,
  composerHeightCaps,
  composerInputLabel,
  draftPartIcon,
  draftPartOverlayIcon,
  showAttachmentBudget,
} from "../src/state/composerLayout.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the editor and attachment tray shrink together when the keyboard opens", () => {
  // At rest on a tall phone the caps match the full phone layout.
  assert.deepEqual(composerHeightCaps(844, 0), {
    inputMaxHeight: 180,
    trayMaxHeight: 160,
  });
  const typing = composerHeightCaps(844, 336);
  assert.ok(typing.inputMaxHeight >= 44);
  assert.ok(typing.trayMaxHeight >= 48);
  assert.ok(typing.inputMaxHeight < 180);
  assert.ok(typing.trayMaxHeight < 160);
  // Editor, tray and the fixed controls stay within 55% of the space above the keyboard.
  assert.ok(
    typing.inputMaxHeight + typing.trayMaxHeight + 60 <=
      Math.round((844 - 336) * 0.55),
  );
});

test("short phones and landscape keyboards keep usable minimums", () => {
  assert.deepEqual(composerHeightCaps(667, 260), {
    inputMaxHeight: 90,
    trayMaxHeight: 74,
  });
  const landscape = composerHeightCaps(320, 120);
  assert.ok(landscape.inputMaxHeight >= 44);
  assert.ok(landscape.trayMaxHeight >= 48);
  assert.ok(landscape.inputMaxHeight + landscape.trayMaxHeight + 60 <= 176);
  // Unmeasured viewports fall back to the tall phone instead of collapsing the editor.
  assert.deepEqual(composerHeightCaps(0, Number.NaN), {
    inputMaxHeight: 180,
    trayMaxHeight: 160,
  });
});

test("named attachment chips stay inside a narrow phone row", () => {
  assert.equal(attachmentChipMaxWidth(320), 248);
  assert.equal(attachmentChipMaxWidth(430), 300);
  assert.equal(attachmentChipMaxWidth(0), 288);
});

test("chip file names keep their extension when the stem truncates", () => {
  assert.deepEqual(chipFileName("quarterly-report-final.pdf"), {
    stem: "quarterly-report-final",
    extension: ".pdf",
  });
  assert.deepEqual(chipFileName("archive.tar.gz"), {
    stem: "archive.tar",
    extension: ".gz",
  });
  assert.deepEqual(chipFileName("src/deep/module.test.tsx"), {
    stem: "src/deep/module.test",
    extension: ".tsx",
  });
  assert.deepEqual(chipFileName("pasted-text-2.txt"), {
    stem: "pasted-text-2",
    extension: ".txt",
  });
  // No extension to keep: the whole name truncates as one.
  for (const name of ["README", ".env", "notes.", "folder.name/file", "a.verylongsuffixhere"]) {
    assert.deepEqual(chipFileName(name), { stem: name, extension: "" }, name);
  }
  const composer = read("../src/features/Composer.tsx");
  assert.match(composer, /<ChipFileName name=\{entry\.meta\.name\}/);
  assert.match(composer, /<ChipFileName name=\{contextLabel\(part\)\} \/>/);
  assert.match(composer, /<ChipFileName name=\{paste\.name\} \/>/);
});

test("a stale chip on a narrow phone shrinks its mention and label, not the extension", () => {
  // Worst case the split allows: a 12 character extension beside a mention
  // and the stale label inside the 248 wide chip a 320 phone gets. The stem
  // alone cannot absorb that, so the mention and label must truncate too.
  assert.equal(attachmentChipMaxWidth(320), 248);
  assert.deepEqual(chipFileName("quarterly-report-final.abcdefghijk"), {
    stem: "quarterly-report-final",
    extension: ".abcdefghijk",
  });
  const composer = read("../src/features/Composer.tsx");
  // The extension never shrinks; the stem beside it does.
  assert.match(
    composer,
    /numberOfLines=\{1\} tone=\{tone\} style=\{\{ flexShrink: 0 \}\}>\s*\{extension\}/,
  );
  // Both chip mentions (upload and attachment) and the stale label shrink
  // and truncate on one line instead of pushing past the chip width.
  const shrinkable = composer.match(
    /tone="secondary" numberOfLines=\{1\} style=\{\{ flexShrink: 1, minWidth: 0 \}\}/g,
  );
  assert.equal(shrinkable?.length, 3);
  assert.match(composer, /flexShrink: 1, minWidth: 0 \}\}>\s*Upload expired/);
  // Truncation is visual only: the tap labels keep the full name, mention,
  // and expired state, and the failed upload keeps its negative tone.
  assert.match(composer, /Re-attach \$\{part\.name\}.*Its upload has expired/);
  assert.match(composer, /tone=\{entry\.state === "failed" \? "negative" : undefined\}/);
});

test("folded pastes alone never show the attachment budget", () => {
  assert.equal(showAttachmentBudget(0, 0), false);
  assert.equal(showAttachmentBudget(1, 0), true);
  assert.equal(showAttachmentBudget(0, 1), true);
});

test("draft chips pick the part's own glyph and keep failure states distinct", () => {
  assert.equal(draftPartIcon({ type: "thread_reference" }), "text.bubble");
  assert.equal(draftPartIcon({ type: "pull_request_reference" }), "arrow.triangle.pull");
  assert.equal(draftPartIcon({ type: "skill", name: "review" }), "sparkles");
  assert.equal(draftPartIcon({ type: "file_mention" }), "doc.plaintext");
  assert.equal(
    draftPartIcon({ type: "attachment", name: "notes.md", media_type: "text/markdown" }),
    "doc.plaintext",
  );
  assert.equal(
    draftPartIcon({ type: "attachment", name: "spec.pdf", media_type: "application/pdf" }),
    "doc.plaintext",
  );
  assert.equal(
    draftPartOverlayIcon({ type: "attachment", name: "spec.pdf", media_type: "application/pdf" }),
    "doc.plaintext",
  );
  assert.equal(
    draftPartIcon({ type: "attachment", name: "photo.jpg", media_type: "image/jpeg" }),
    "photo",
  );
  assert.equal(
    draftPartIcon({ type: "attachment", name: "photo", media_type: " IMAGE/JPEG " }),
    "photo",
  );
  assert.equal(
    draftPartIcon({ type: "attachment", name: "clip.mov", media_type: "video/quicktime" }),
    "paperclip",
  );
  assert.equal(
    draftPartIcon(
      { type: "attachment", name: "photo.jpg", media_type: "image/jpeg" },
      true,
    ),
    "exclamationmark.triangle",
  );
  assert.equal(
    draftPartOverlayIcon({ type: "attachment", name: "notes.txt", media_type: "text/plain" }),
    "doc.plaintext",
  );
  assert.equal(
    draftPartOverlayIcon({ type: "attachment", name: "photo.jpg", media_type: "image/jpeg" }),
    "xmark",
  );
  assert.equal(
    draftPartOverlayIcon(
      { type: "attachment", name: "photo.jpg", media_type: "image/jpeg" },
      true,
    ),
    "exclamationmark.arrow.triangle.2.circlepath",
  );
});

test("the composer wires responsive caps, theme keyboard, budget and /new-thread", () => {
  const composer = read("../src/features/Composer.tsx");
  assert.match(composer, /composerHeightCaps\(windowHeight, keyboardHeight\)/);
  assert.match(composer, /maxHeight:\s*caps\.inputMaxHeight/);
  assert.match(composer, /maxHeight:\s*caps\.trayMaxHeight/);
  assert.match(composer, /keyboardAppearance=\{dark \? "dark" : "light"\}/);
  assert.match(composer, /showAttachmentBudget\(attachments\.length, uploads\.length\)/);
  assert.match(composer, /router\.dismissTo\("\/new-thread"\)/);
  assert.doesNotMatch(composer, /router\.dismissTo\("\/"\)/);
});

test("the composer input speaks why a thread cannot take a message", () => {
  assert.equal(composerInputLabel(false), "Message");
  assert.equal(composerInputLabel(true), "Follow-up message");
  assert.equal(composerInputLabel(false, "  "), "Message");
  assert.equal(
    composerInputLabel(false, "This subagent has finished"),
    "Message. This subagent has finished.",
  );
  assert.equal(
    composerInputLabel(
      false,
      "This thread is read-only. It can no longer be continued.",
    ),
    "Message. This thread is read-only. It can no longer be continued.",
  );
  assert.equal(
    composerInputLabel(
      false,
      "This thread only records tool calls from another machine",
    ),
    "Message. This thread only records tool calls from another machine.",
  );
  assert.equal(
    composerInputLabel(
      false,
      "This thread is moving or has moved to another machine",
    ),
    "Message. This thread is moving or has moved to another machine.",
  );
  const composer = read("../src/features/Composer.tsx");
  assert.match(
    composer,
    /accessibilityLabel=\{composerInputLabel\(running, blockedReason\)\}/,
  );
  assert.doesNotMatch(composer, /composerInputLabel\(running, placeholderOverride\)/);
  // A working subagent placeholder invites a message. It is visual only:
  // the spoken name stays plain Message or Follow-up message, with no
  // repeated invitation, because no blocked reason is passed for it.
  const thread = read("../app/thread/[id].tsx");
  assert.match(thread, /blockedReason=\{composerBlockedReason\}/);
  assert.match(thread, /placeholder=\{composerPlaceholder\}/);
  assert.match(
    thread,
    /composerPlaceholder =\s*composerBlockedReason \?\?\s*\(subagentWorking\s*\? "Message this subagent\u2026"\s*: pal\s*\? palPlaceholder\(/,
  );
  const blockedBlock = thread.slice(
    thread.indexOf("const composerBlockedReason"),
    thread.indexOf("const composerPlaceholder"),
  );
  assert.doesNotMatch(blockedBlock, /Message this subagent/);
  assert.match(blockedBlock, /subagent && !subagentWorking/);
});
