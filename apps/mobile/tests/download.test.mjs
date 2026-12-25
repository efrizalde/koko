import assert from "node:assert/strict";
import test from "node:test";
import { downloadName, threadDownloadPath } from "../src/state/downloadModel.ts";

test("downloads stay inside the chosen directory and preserve file extensions", () => {
  assert.equal(downloadName("../../private\\reports/plan.pdf"), "plan.pdf");
  assert.equal(downloadName("C:\\build\\Koko Preview.apk"), "Koko Preview.apk");
  assert.equal(downloadName(".."), "Download");
  assert.equal(downloadName("a\u202E?b.txt"), "a__b.txt");
  assert.ok(downloadName("字".repeat(200) + ".zip").endsWith(".zip"));
});

test("image labels use the actual format, not a caption or thumbnail suffix", () => {
  const bytes = s => Uint8Array.from(Buffer.from(s, "latin1"));
  assert.equal(downloadName("Photo.jpg", bytes("\x89PNG\r\n\x1a\n")), "Photo.png");
  assert.equal(downloadName("From agent", bytes("\xff\xd8\xff")), "From agent.jpg");
  assert.equal(downloadName("A", bytes("RIFF....WEBP")), "A.webp");
  assert.equal(downloadName("A", bytes("....ftypavif")), "A.avif");
  assert.throws(() => downloadName("image.png", bytes("<html>")));
});

test("a thread file path stays a single parameter on the original file route", () => {
  const path = "C:\\My Project\\a#1 & x?.zip";
  const url = new URL(threadDownloadPath("a/b", path), "https://example.org");
  assert.equal(url.pathname, "/threads/a%2Fb/file");
  assert.deepEqual([...url.searchParams], [["path", path]]);
});
