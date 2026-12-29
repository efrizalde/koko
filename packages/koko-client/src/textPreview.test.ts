import assert from "node:assert/strict";
import { test } from "node:test";
import { formatBytes, textPreviewOf, textPreviewRange, TEXT_PREVIEW_BYTES, truncatedNote } from "./textPreview.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

test("a whole small file previews untruncated", () => {
  const body = bytes("1\n00:00:01,000 --> 00:00:02,000\nHello\n");
  assert.deepEqual(textPreviewOf(body, body.length), { kind: "text", text: "1\n00:00:01,000 --> 00:00:02,000\nHello\n", truncated: false });
});

test("a partial fetch is truncated and never ends mid-character", () => {
  const body = bytes("héllo wörld, this is a longer line");
  // Cut inside the two-byte é.
  const cut = body.subarray(0, 2);
  const preview = textPreviewOf(cut, body.length);
  assert.deepEqual(preview, { kind: "text", text: "h", truncated: true });
  const whole = textPreviewOf(body.subarray(0, 3), body.length);
  assert.deepEqual(whole, { kind: "text", text: "hé", truncated: true });
});

test("bytes with NULs are binary whatever the name claimed", () => {
  assert.deepEqual(textPreviewOf(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]), 6), { kind: "binary" });
  assert.deepEqual(textPreviewOf(new Uint8Array([]), 0), { kind: "text", text: "", truncated: false });
});

test("malformed UTF-8 degrades to replacement glyphs, not a failure", () => {
  const preview = textPreviewOf(new Uint8Array([0x61, 0xff, 0x62]), 3);
  assert.equal(preview.kind, "text");
  if (preview.kind === "text") assert.equal(preview.text, "a\uFFFD" + "b");
});

test("the fetch bound and its wording stay plain", () => {
  assert.equal(textPreviewRange(), `bytes=0-${TEXT_PREVIEW_BYTES - 1}`);
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(256 * 1024), "256 KB");
  assert.equal(formatBytes(3 * 1024 * 1024), "3 MB");
  assert.equal(formatBytes(1023 * 1024), "1023 KB");
  assert.equal(formatBytes(1024 * 1024 - 1), "1 MB");
  assert.equal(formatBytes(1024 * 1024 * 1024 - 1), "1 GB");
  assert.equal(truncatedNote(TEXT_PREVIEW_BYTES, 3 * 1024 * 1024), "Showing the first 256 KB of 3 MB.");
});
