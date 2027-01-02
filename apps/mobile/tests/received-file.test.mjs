import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MAX_RECEIVED_BYTES,
  RECEIVED_MIME_TYPES,
  RECEIVED_UTIS,
  isSupportedReceivedFile,
  normalizeReceivedFile,
  receivedFileFromUrl,
  receivedFileName,
  receivedFileRefusal,
} from "../src/state/receivedFileModel.ts";

const require = createRequire(import.meta.url);
const mobileRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("supported types cover images, text and code, documents, and archives", () => {
  for (const file of [
    { name: "shot.png", mimeType: "image/png" },
    { name: "notes.md", mimeType: "text/markdown" },
    { name: "main.rs", mimeType: "text/rust" },
    { name: "report.pdf", mimeType: "application/pdf" },
    { name: "bundle.zip", mimeType: "application/zip" },
    { name: "sheet.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" },
  ])
    assert.equal(isSupportedReceivedFile(file), true, file.name);
});

test("a generic type falls back to the name, a specific unknown type does not", () => {
  assert.equal(isSupportedReceivedFile({ name: "main.ts", mimeType: "application/octet-stream" }), true);
  assert.equal(isSupportedReceivedFile({ name: "archive.tar.gz" }), true);
  assert.equal(isSupportedReceivedFile({ name: "setup.exe", mimeType: "application/octet-stream" }), false);
  assert.equal(isSupportedReceivedFile({ name: "song.mp3", mimeType: "audio/mpeg" }), false);
  assert.equal(isSupportedReceivedFile({ name: "clip.mp4", mimeType: "video/mp4" }), false);
});

test("refusals are plain and land before anything uploads", () => {
  assert.equal(
    receivedFileRefusal({ uri: "file:///a.exe", name: "a.exe", mimeType: "application/x-msdownload", size: 10 }),
    "Koko cannot attach this file type.",
  );
  assert.equal(
    receivedFileRefusal({ uri: "file:///a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 0 }),
    "That file is empty.",
  );
  assert.equal(
    receivedFileRefusal({ uri: "file:///a.pdf", name: "a.pdf", mimeType: "application/pdf", size: MAX_RECEIVED_BYTES + 1 }),
    "That file is over 25 MB.",
  );
  assert.equal(
    receivedFileRefusal({ uri: "file:///a.pdf", name: "a.pdf", mimeType: "application/pdf", size: MAX_RECEIVED_BYTES }),
    null,
  );
});

test("a received name keeps no folder part", () => {
  assert.equal(receivedFileName("/tmp/Inbox/Quarterly report.pdf"), "Quarterly report.pdf");
  assert.equal(receivedFileName("C:\\Users\\me\\notes.txt"), "notes.txt");
  assert.equal(receivedFileName(""), "Received file");
});

test("a native report is checked field by field", () => {
  assert.deepEqual(
    normalizeReceivedFile({ uri: "file:///cache/a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 12 }),
    { uri: "file:///cache/a.pdf", name: "a.pdf", mimeType: "application/pdf", size: 12 },
  );
  assert.equal(normalizeReceivedFile({ name: "gone.pdf" }), null);
  assert.equal(normalizeReceivedFile("junk"), null);
  assert.deepEqual(normalizeReceivedFile({ uri: "file:///cache/b", name: "", size: -1 }), {
    uri: "file:///cache/b",
    name: "Received file",
  });
});

test("only a file URL is an iOS delivery", () => {
  assert.deepEqual(receivedFileFromUrl("file:///var/mobile/Inbox/My%20notes.md"), {
    uri: "file:///var/mobile/Inbox/My%20notes.md",
    name: "My notes.md",
  });
  assert.equal(receivedFileFromUrl("koko://thread/1"), null);
  assert.equal(receivedFileFromUrl("https://example.com/a.pdf"), null);
  assert.equal(receivedFileFromUrl(null), null);
});

test("the plugin offers exactly the model's types on both platforms", () => {
  const appJson = JSON.parse(readFileSync(path.join(mobileRoot, "app.json"), "utf8"));
  assert.ok(appJson.expo.plugins.includes("./plugins/withReceivedFile"));
  const plugin = require(path.join(mobileRoot, "plugins", "withReceivedFile.js"));
  assert.deepEqual(plugin.MIME_TYPES, [...RECEIVED_MIME_TYPES]);
  assert.deepEqual(plugin.UTIS, [...RECEIVED_UTIS]);
});

test("android filters land on the launcher activity once, however often prebuild runs", () => {
  const plugin = require(path.join(mobileRoot, "plugins", "withReceivedFile.js"));
  const manifest = {
    manifest: {
      application: [
        {
          activity: [
            {
              $: { "android:name": ".MainActivity" },
              "intent-filter": [
                {
                  action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
                  category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }],
                },
              ],
            },
          ],
        },
      ],
    },
  };
  plugin.applyAndroidManifest(manifest);
  plugin.applyAndroidManifest(manifest);
  const filters = manifest.manifest.application[0].activity[0]["intent-filter"];
  assert.equal(filters.length, 3);
  const actions = filters.map((filter) => filter.action[0].$["android:name"]);
  assert.deepEqual(actions, [
    "android.intent.action.MAIN",
    "android.intent.action.SEND",
    "android.intent.action.VIEW",
  ]);
  const send = filters[1];
  assert.ok(send.data.some((entry) => entry.$["android:mimeType"] === "image/*"));
  assert.ok(send.data.some((entry) => entry.$["android:mimeType"] === "application/pdf"));
});

test("ios document types copy into the inbox, never open in place", () => {
  const plugin = require(path.join(mobileRoot, "plugins", "withReceivedFile.js"));
  const plist = plugin.applyInfoPlist({});
  assert.equal(plist.LSSupportsOpeningDocumentsInPlace, false);
  assert.equal(plist.CFBundleDocumentTypes.length, 1);
  assert.equal(plist.CFBundleDocumentTypes[0].LSHandlerRank, "Alternate");
  assert.deepEqual(plist.CFBundleDocumentTypes[0].LSItemContentTypes, [...RECEIVED_UTIS]);
});

test("leaving the screen without attaching cancels the pending file", () => {
  const screen = readFileSync(path.join(mobileRoot, "app", "received-file.tsx"), "utf8");
  // Header back, swipe back, and Android back pop the screen without
  // clearing the pending file, and the host never pushes the same file
  // twice, so unmount itself has to clear and delete it.
  assert.match(screen, /useEffect\(\s*\(\) => \(\) => \{\s*if \(pending\.current\) clearPendingReceivedFile\(pending\.current, true\);/);
  // Back is the one cancel control; the in-screen Cancel only shows
  // when the screen is the root and has no back.
  assert.match(screen, /\{!router\.canGoBack\(\) \? \(/);
  // Leaving mid-copy is blocked, and the attaching row says so.
  assert.match(screen, /usePreventRemove\(!!busy/);
  assert.match(screen, /trailing=\{busy === thread\.id \? <Busy \/> : undefined\}/);
});

test("a solo picker section keeps its gap from the file group", () => {
  const screen = readFileSync(path.join(mobileRoot, "app", "received-file.tsx"), "utf8");
  // No machine name means no section header, so the section itself
  // carries the 32 group gap. With an error banner above it, the
  // banner margin below tops up instead of stacking.
  assert.match(screen, /section\.name\s*\?\s*undefined\s*:\s*\{ marginTop: error \? space\.xl : space\["2xl"\] \}/);
});

test("android measures the copied stream, never the provider size claim", () => {
  const module = readFileSync(
    path.join(
      mobileRoot,
      "modules",
      "koko-received-file",
      "android",
      "src",
      "main",
      "java",
      "dev",
      "koko",
      "mobile",
      "receivedfile",
      "KokoReceivedFileModule.kt",
    ),
    "utf8",
  );
  // Stream-only providers report no size, or size 0, for real bytes, so
  // the reported size is the copy on disk, and the copy stops one byte
  // past the same cap the model refuses over.
  assert.doesNotMatch(module, /OpenableColumns\.SIZE/);
  assert.match(module, /putDouble\("size", file\.length\(\)\.toDouble\(\)\)/);
  assert.match(module, /private const val MAX_RECEIVED_BYTES = 25L \* 1024 \* 1024/);
  assert.equal(MAX_RECEIVED_BYTES, 25 * 1024 * 1024);
  assert.match(module, /MAX_RECEIVED_BYTES \+ 1 - copied/);
  // A failed copy leaves no partial file behind.
  assert.match(module, /destination\?\.delete\(\)/);
});
