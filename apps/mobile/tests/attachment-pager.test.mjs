import assert from "node:assert/strict";
import test from "node:test";
import {
  pageTarget,
  pagerPosition,
  positionLabel,
  previewableAttachments,
  swipePageStep,
} from "../src/state/attachmentPager.ts";

// One message mixing words, images, a text file, and parts with no preview.
const message = [
  { type: "text", text: "here they are" },
  { type: "attachment", asset_id: "a1", name: "front.png", media_type: "image/png", size: 10 },
  { type: "attachment", asset_id: "a2", name: "notes.md", media_type: "text/markdown", size: 20 },
  { type: "attachment", asset_id: "a3", name: "voice.m4a", media_type: "audio/mp4", size: 30 },
  { type: "image", media_type: "image/jpeg", data: "…" },
  { type: "attachment", asset_id: "a4", name: "archive.zip", media_type: "application/zip", size: 40 },
  { type: "attachment", asset_id: "a5", name: "report.pdf", media_type: "application/pdf", size: 50 },
];

test("a message's images, text files, and PDFs page in message order, the rest stay out", () => {
  assert.deepEqual(previewableAttachments(message), [
    { partIndex: 1, kind: "image", name: "front.png" },
    { partIndex: 2, kind: "text", name: "notes.md" },
    { partIndex: 4, kind: "image", name: "Attached image" },
    { partIndex: 6, kind: "pdf", name: "report.pdf" },
  ]);
});

test("opening the second attachment starts at the second page", () => {
  const items = previewableAttachments(message);
  assert.equal(pagerPosition(items, 2), 1);
  assert.equal(positionLabel(1, items.length), "2 of 4");
  assert.equal(pagerPosition(items, 3), -1);
});

test("paging clamps at both ends instead of wrapping", () => {
  assert.equal(pageTarget(1, 1, 3), 2);
  assert.equal(pageTarget(1, -1, 3), 0);
  assert.equal(pageTarget(2, 1, 3), null);
  assert.equal(pageTarget(0, -1, 3), null);
});

test("a single attachment carries no position", () => {
  assert.equal(positionLabel(0, 1), null);
  assert.equal(pageTarget(0, 1, 1), null);
});

test("media parts only classify as pdf when their MIME type is application/pdf", () => {
  const mediaMessage = [
    { type: "media", media: { mime: "audio/mpeg", hash: "h1" } },
    { type: "media", media: { mime: "application/zip", hash: "h2" } },
    { type: "media", media: { mime: "application/octet-stream", hash: "h3" } },
    { type: "media", media: { mime: "application/pdf; charset=binary", hash: "h4" } },
    { type: "media", media: { mime: "image/png", hash: "h5" } },
  ];
  assert.deepEqual(previewableAttachments(mediaMessage), [
    { partIndex: 3, kind: "pdf", name: "Document.pdf" },
    { partIndex: 4, kind: "image", name: "Attached image" },
  ]);
});

test("a clear sideways swipe pages, left for next and right for previous", () => {
  assert.equal(swipePageStep({ translationX: -90, translationY: 10, velocityX: -200 }), 1);
  assert.equal(swipePageStep({ translationX: 90, translationY: -10, velocityX: 200 }), -1);
  assert.equal(swipePageStep({ translationX: -30, translationY: 4, velocityX: -900 }), 1);
});

test("zoomed, vertical, and short slow drags never page", () => {
  // Pinch-zoomed: the drag pans the image.
  assert.equal(swipePageStep({ translationX: -120, translationY: 0, velocityX: -900, scale: 2.5 }), 0);
  // Flick down to close, and a text page scrolling: vertical wins.
  assert.equal(swipePageStep({ translationX: -20, translationY: 160, velocityX: -100 }), 0);
  assert.equal(swipePageStep({ translationX: -80, translationY: 120, velocityX: -900 }), 0);
  // A short, slow sideways drift settles back on the same page.
  assert.equal(swipePageStep({ translationX: -40, translationY: 2, velocityX: -120 }), 0);
  // A flick against the drag direction is not a page either.
  assert.equal(swipePageStep({ translationX: -30, translationY: 2, velocityX: 900 }), 0);
});

test("an image type in another case still pages, like the PDF and text checks", () => {
  const parts = [
    { type: "media", media: { mime: "IMAGE/PNG", hash: "h1" } },
    { type: "attachment", asset_id: "a1", name: "front.png", media_type: "Image/JPEG", size: 10 },
    { type: "attachment", asset_id: "a2", name: "scan", media_type: " image/webp", size: 10 },
  ];
  assert.deepEqual(previewableAttachments(parts), [
    { partIndex: 0, kind: "image", name: "Attached image" },
    { partIndex: 1, kind: "image", name: "front.png" },
    { partIndex: 2, kind: "image", name: "scan" },
  ]);
});
