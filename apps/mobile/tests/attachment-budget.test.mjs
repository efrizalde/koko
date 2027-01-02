import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  admitFiles,
  admitSeededParts,
  draftBudgetUsage,
} from "../src/state/attachmentBudgetModel.ts";
import {
  MAX_ATTACHMENT_BYTES_PER_MESSAGE,
  MAX_ATTACHMENTS_PER_MESSAGE,
  budgetLabel,
} from "../../../packages/koko-client/src/attachmentBudget.ts";

const MiB = 1024 * 1024;
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

test("the draft's usage counts attachment parts and pre-uploads, not other parts", () => {
  const usage = draftBudgetUsage(
    [
      { type: "attachment", size: 3 * MiB },
      { type: "thread_reference" },
      { type: "attachment" },
    ],
    [{ size: 2 * MiB }, {}],
  );
  assert.deepEqual(usage, { count: 4, bytes: 5 * MiB });
  assert.equal(budgetLabel(usage), "4/20 · 5 MB/100 MB");
});

test("picked files that fit are admitted in order; the rest are refused by name", () => {
  const current = { count: MAX_ATTACHMENTS_PER_MESSAGE - 2, bytes: 90 * MiB };
  const admission = admitFiles(current, [
    { name: "a.png", size: 6 * MiB },
    { name: "b.png", size: 6 * MiB },
    { name: "c.png", size: 1 * MiB },
    { name: "d.png", size: 1 },
  ]);
  // a fits, b would pass the byte budget, c still fits the count, d is one too many.
  assert.deepEqual(admission.accepted.map((f) => f.name), ["a.png", "c.png"]);
  assert.deepEqual(admission.refused.map((f) => f.name), ["b.png", "d.png"]);
  assert.match(admission.refused[0].reason, /100 MB/);
  assert.match(admission.refused[1].reason, /20 attachments/);
  assert.deepEqual(admission.usage, {
    count: MAX_ATTACHMENTS_PER_MESSAGE,
    bytes: 97 * MiB,
  });
  assert.ok(admission.usage.bytes <= MAX_ATTACHMENT_BYTES_PER_MESSAGE);
});

test("a file with no reported size counts toward the count alone", () => {
  const admission = admitFiles({ count: 19, bytes: 99 * MiB }, [
    { name: "Photo.jpg" },
    { name: "extra.jpg" },
  ]);
  assert.deepEqual(admission.accepted.map((f) => f.name), ["Photo.jpg"]);
  assert.deepEqual(admission.refused.map((f) => f.name), ["extra.jpg"]);
});

test("a nonsensical size counts toward the count alone and never poisons the total", () => {
  const usage = draftBudgetUsage(
    [
      { type: "attachment", size: Number.NaN },
      { type: "attachment", size: -5 * MiB },
      { type: "attachment", size: 2 * MiB },
    ],
    [{ size: Number.POSITIVE_INFINITY }],
  );
  assert.deepEqual(usage, { count: 4, bytes: 2 * MiB });

  // A NaN byte total would pass every later comparison, so the file after
  // it must still meet the real budget.
  const admission = admitFiles({ count: 0, bytes: 99 * MiB }, [
    { name: "unknown.png", size: Number.NaN },
    { name: "big.png", size: 6 * MiB },
  ]);
  assert.deepEqual(admission.accepted.map((f) => f.name), ["unknown.png"]);
  assert.deepEqual(admission.refused.map((f) => f.name), ["big.png"]);
  assert.deepEqual(admission.usage, { count: 1, bytes: 99 * MiB });

  const seeded = admitSeededParts({ count: 0, bytes: Number.NaN }, [
    { type: "attachment", name: "seed.png", size: -1 },
    { type: "attachment", name: "huge.png", size: 60 * MiB },
  ]);
  assert.deepEqual(seeded.accepted.map((part) => part.name), ["seed.png"]);
  assert.deepEqual(seeded.refused.map((part) => part.name), ["huge.png"]);
  assert.deepEqual(seeded.usage, { count: 1, bytes: 0 });
});

test("seeded attachments are admitted against the budget; other parts join as before", () => {
  const current = { count: MAX_ATTACHMENTS_PER_MESSAGE - 1, bytes: 98 * MiB };
  const admission = admitSeededParts(current, [
    { type: "file_mention", path: "src/main.ts" },
    { type: "attachment", name: "big.png", size: 4 * MiB },
    { type: "attachment", name: "small.png", size: 1 * MiB },
    { type: "attachment", name: "extra.png", size: 1 },
  ]);
  // The mention is not an attachment, big.png passes the byte budget,
  // small.png takes the last slot, extra.png is one too many.
  assert.deepEqual(
    admission.accepted.map((part) => part.name ?? part.path),
    ["src/main.ts", "small.png"],
  );
  assert.deepEqual(admission.refused.map((part) => part.name), ["big.png", "extra.png"]);
  assert.match(admission.refused[0].reason, /100 MB/);
  assert.match(admission.refused[1].reason, /20 attachments/);
  assert.deepEqual(admission.usage, {
    count: MAX_ATTACHMENTS_PER_MESSAGE,
    bytes: 99 * MiB,
  });
});

test("a blank attachment name still names the refusal", () => {
  const current = { count: MAX_ATTACHMENTS_PER_MESSAGE, bytes: 0 };
  const picked = admitFiles(current, [{ name: "  ", size: 1 }]);
  assert.deepEqual(picked.refused.map((file) => file.name), ["Attachment"]);
  const seeded = admitSeededParts(current, [{ type: "attachment", name: "", size: 1 }]);
  assert.deepEqual(seeded.refused.map((part) => part.name), ["Attachment"]);
});

test("mobile tiles load thumbnails first and fall back to the original", () => {
  const requests = read("../src/state/machineRequests.ts");
  assert.match(requests, /\/thumb`/);
  assert.match(requests, /agentImageThumbnailSource/);
  const authed = read("../src/ui/AuthedImage.tsx");
  assert.match(authed, /fallbackSource/);
  assert.match(authed, /setFailedUri\(sourceUri!\)/);
  for (const surface of [
    "../src/features/MessagePart.tsx",
    "../src/features/UserMessageBubble.tsx",
    "../src/features/Transcript.tsx",
    "../src/features/WorkRow.tsx",
    "../src/features/Composer.tsx",
  ]) {
    const source = read(surface);
    assert.match(source, /thumbnailSource|agentImageThumbnailSource/, surface);
    assert.match(source, /fallbackSource/, surface);
  }
  // Opening an image still loads the original, with the thumbnail behind it.
  const bubble = read("../src/features/UserMessageBubble.tsx");
  assert.match(bubble, /<Lightbox\r?\n\s+source=\{imageSource\(/);
  assert.match(bubble, /thumbnailSource=\{thumbnailSource\(/);
});

test("the mobile composer shows and enforces the shared budget", () => {
  const composer = read("../src/features/Composer.tsx");
  assert.match(composer, /Attachments \$\{budgetLabel\(budget\)\}/);
  assert.match(composer, /admitFiles\(budget, named\)/);
  assert.match(composer, /refused\.name\}: \$\{refused\.reason\}/);
  // Camera captures, menu picks, stale re-attach replacements, and
  // pasted files are admitted through the same budget, and seeded
  // context parts too.
  assert.equal(composer.match(/admitFiles\(/g).length, 5);
  assert.match(composer, /admitSeededParts\(/);
});
