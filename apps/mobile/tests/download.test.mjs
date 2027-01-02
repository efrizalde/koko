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
  // BMP and TIFF photos save under their real format instead of throwing.
  const bmp = Uint8Array.from([0x42, 0x4d, 0x3a, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0]);
  assert.equal(downloadName("Photo.jpg", bmp), "Photo.bmp");
  assert.equal(downloadName("Photo.BMP", bmp), "Photo.BMP");
  assert.equal(downloadName("Scan.jpg", bytes("II*\0")), "Scan.tiff");
  assert.equal(downloadName("Scan.tif", bytes("MM\0*")), "Scan.tif");
  assert.equal(downloadName("Scan", bytes("II+\0")), "Scan.tiff");
  assert.throws(() => downloadName("image.png", bytes("<html>")));
});

test("a thread file path stays a single parameter on the original file route", () => {
  const path = "C:\\My Project\\a#1 & x?.zip";
  const url = new URL(threadDownloadPath("a/b", path), "https://example.org");
  assert.equal(url.pathname, "/threads/a%2Fb/file");
  assert.deepEqual([...url.searchParams], [["path", path]]);
});

test("a shortened download name never splits a character at the cut", () => {
  const head = "a".repeat(54);
  // Each of these characters is wider than the one code point left.
  assert.equal(downloadName(head + "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}.zip"), head + ".zip");
  assert.equal(downloadName(head + "\u{1F1EE}\u{1F1E9}.zip"), head + ".zip");
  assert.equal(downloadName(head + "e\u0301" + "b".repeat(10) + ".zip"), head + ".zip");
  // The cut leaves no space stranded before the extension.
  assert.equal(downloadName(head + " " + "b".repeat(10) + ".zip"), head + ".zip");
  // A single character wider than the whole stem still saves under a name.
  assert.equal(downloadName("e" + "\u0301".repeat(60) + ".zip"), "Download.zip");
});
