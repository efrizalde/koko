import assert from "node:assert/strict";
import { test } from "node:test";
import { baseMediaType, fileExtension, isTextAttachment, uploadMediaType } from "./mediaTypes.ts";

test("subtitle and transcript names preview as text whatever type was reported", () => {
  for (const name of ["subs.srt", "subs.smi", "subs.sami", "chat.jsonl", "chat.ndjson", "SUBS.SRT", "a.b.Jsonl"]) {
    assert.equal(isTextAttachment(name, "application/x-subrip"), true, name);
    assert.equal(isTextAttachment(name, "application/octet-stream"), true, name);
    assert.equal(isTextAttachment(name, undefined), true, name);
  }
});

test("text media types preview as text; other types keep today's behavior", () => {
  assert.equal(isTextAttachment("notes.txt", "text/plain"), true);
  assert.equal(isTextAttachment("notes.md", "text/markdown; charset=utf-8"), true);
  assert.equal(isTextAttachment("data.csv", "text/csv"), true);
  assert.equal(isTextAttachment("photo.png", "image/png"), false);
  assert.equal(isTextAttachment("archive.zip", "application/zip"), false);
  assert.equal(isTextAttachment("movie.mp4", "video/mp4"), false);
  assert.equal(isTextAttachment("data.json", "application/json"), false);
  assert.equal(isTextAttachment("srt", "application/octet-stream"), false, "no extension, no text treatment");
  assert.equal(isTextAttachment(".srt", "application/octet-stream"), false, "a dotfile name is not an extension");
  assert.equal(isTextAttachment("subs.srt.bak", "application/octet-stream"), false);
});

test("uploads of text-like names carry a text type; jfif and others are unchanged", () => {
  assert.equal(uploadMediaType("subs.srt", "application/x-subrip"), "text/plain; charset=utf-8");
  assert.equal(uploadMediaType("chat.ndjson", "application/x-ndjson"), "text/plain; charset=utf-8");
  assert.equal(uploadMediaType("photo.jfif", "application/octet-stream"), "image/jpeg");
  assert.equal(uploadMediaType("photo.png", "image/png"), "image/png");
  assert.equal(uploadMediaType("mystery.bin", null), "application/octet-stream");
});

test("extension and media type helpers read names plainly", () => {
  assert.equal(fileExtension("a/b/c.SRT"), "srt");
  assert.equal(fileExtension("noext"), "");
  assert.equal(fileExtension("trailing."), "");
  assert.equal(baseMediaType("Text/Plain; Charset=UTF-8"), "text/plain");
  assert.equal(baseMediaType(undefined), "");
});

test("audio names classify as audio; an ambiguous webm name does not", async () => {
  const { isAudioAttachment, formatDurationMs } = await import("./mediaTypes.ts");
  assert.equal(isAudioAttachment("note.m4a", "application/octet-stream"), true);
  assert.equal(isAudioAttachment("voice.webm", "audio/webm"), true);
  assert.equal(isAudioAttachment("clip.webm", "video/webm"), false);
  assert.equal(isAudioAttachment("clip.webm", undefined), false);
  assert.equal(uploadMediaType("note.m4a", "application/octet-stream"), "audio/mp4");
  assert.equal(uploadMediaType("note.wav", null), "audio/wav");
  assert.equal(uploadMediaType("voice.webm", "video/webm"), "video/webm", "the daemon sniffs webm content");
  assert.equal(formatDurationMs(65_000), "1:05");
  assert.equal(formatDurationMs(3_723_000), "1:02:03");
});
