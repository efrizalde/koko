import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  createFilePasteRouter,
  normalizeFilePasteEvent,
  pastedFileName,
} from "../src/state/filePasteModel.ts";

const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("a pasted file keeps its original name, without any folder part", () => {
  assert.equal(pastedFileName("Quarterly report.pdf"), "Quarterly report.pdf");
  assert.equal(pastedFileName("/private/tmp/Voice memo.m4a"), "Voice memo.m4a");
  assert.equal(pastedFileName("C:\\Users\\me\\notes.txt"), "notes.txt");
});

test("a nameless pasted file gets a plain name and its type extension", () => {
  assert.equal(pastedFileName("", "application/pdf"), "Pasted file.pdf");
  assert.equal(pastedFileName("Recording", "audio/mp4"), "Recording.m4a");
  assert.equal(pastedFileName(""), "Pasted file");
});

test("an extensionless pasted file keeps its type in the name", () => {
  // Android can report these types for a display name with no extension.
  assert.equal(pastedFileName("archive", "application/zip"), "archive.zip");
  assert.equal(pastedFileName("", "application/json"), "Pasted file.json");
  assert.equal(pastedFileName("notes", "text/markdown"), "notes.md");
  assert.equal(pastedFileName("clip", "video/webm"), "clip.webm");
  assert.equal(
    pastedFileName("sheet", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    "sheet.xlsx",
  );
  // The reported type may carry parameters or capitals.
  assert.equal(pastedFileName("log", "Text/Plain; charset=utf-8"), "log.txt");
  // A trailing dot is not an extension, and never doubles up.
  assert.equal(pastedFileName("archive.", "application/zip"), "archive.zip");
  assert.equal(pastedFileName("...", "application/pdf"), "Pasted file.pdf");
  // A name that already carries an extension is left alone.
  assert.equal(pastedFileName("archive.zip", "application/json"), "archive.zip");
});

test("a native paste report is checked field by field", () => {
  assert.deepEqual(
    normalizeFilePasteEvent({
      files: [
        { uri: "file:///cache/a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 12 },
        { uri: "", name: "gone.pdf" },
        { name: "no uri.pdf" },
        "junk",
        { uri: "file:///cache/b", name: "", mimeType: "audio/mp4", size: -1 },
      ],
      error: "That file could not be pasted. Try the attach button instead.",
    }),
    {
      files: [
        { uri: "file:///cache/a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 12 },
        { uri: "file:///cache/b", name: "Pasted file.m4a", mimeType: "audio/mp4" },
      ],
      error: "That file could not be pasted. Try the attach button instead.",
    },
  );
  assert.deepEqual(normalizeFilePasteEvent(null), { files: [] });
  assert.deepEqual(normalizeFilePasteEvent({ files: "nope" }), { files: [] });
});

test("one paste goes to the composer that claimed it, and only that one", () => {
  const router = createFilePasteRouter();
  const seen = [];
  const releaseFirst = router.claim((event) => seen.push(["first", event.files.length]));
  router.claim((event) => seen.push(["second", event.files.length]));
  // Releasing the replaced claim must not drop the live one.
  releaseFirst();
  assert.equal(router.dispatch({ files: [{ uri: "file:///a.pdf", name: "a.pdf" }] }), true);
  assert.deepEqual(seen, [["second", 1]]);
});

test("a paste with no claiming composer goes nowhere", () => {
  const router = createFilePasteRouter();
  const release = router.claim(() => assert.fail("released claim still received a paste"));
  release();
  assert.equal(router.dispatch({ files: [] }), false);
});

test("the native module is registered for both platforms", () => {
  const config = JSON.parse(
    readFileSync(path.join(mobileRoot, "modules/koko-file-paste/expo-module.config.json"), "utf8"),
  );
  assert.deepEqual(config.apple.modules, ["KokoFilePasteModule"]);
  assert.deepEqual(config.android.modules, ["dev.koko.mobile.filepaste.KokoFilePasteModule"]);
  const swift = readFileSync(
    path.join(mobileRoot, "modules/koko-file-paste/ios/KokoFilePasteModule.swift"),
    "utf8",
  );
  const kotlin = readFileSync(
    path.join(
      mobileRoot,
      "modules/koko-file-paste/android/src/main/java/dev/koko/mobile/filepaste/KokoFilePasteModule.kt",
    ),
    "utf8",
  );
  // Both sides watch only the focused composer and leave text pastes alone.
  for (const source of [swift, kotlin]) {
    assert.match(source, /composerFocused/);
    assert.match(source, /onFilePaste/);
    assert.match(source, /setComposerFocused/);
  }
  assert.match(swift, /hasStrings/);
  assert.match(kotlin, /hasText/);
});
