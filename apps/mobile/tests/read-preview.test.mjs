import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isRasterImagePath, readPreviewModel } from "../src/state/readPreview.ts";
import { toolLine } from "../../../packages/koko-client/src/toolActivity.ts";
import { toolPreview } from "../../../packages/koko-client/src/toolPreview.ts";

const HASH = "a".repeat(64);
const call = (name, input) => ({ id: "call", name, input });
const model = (c, output, extra = {}) => {
  const preview = toolPreview(c, output, "", !!extra.isError, true);
  const activity = toolLine(c, true);
  return {
    preview,
    model: readPreviewModel({
      call: c,
      output,
      preview,
      activity: activity.kind,
      complete: true,
      isError: !!extra.isError,
    }),
  };
};

test("a Read image keeps its text and shows the stored image once", () => {
  const stored = { koko_media: { hash: HASH, mime: "image/png", size: 4_000 } };
  const output = {
    content: [
      { type: "image", source: { type: "base64", media_type: "image/png", data: stored } },
      { type: "text", text: "Read image /w/shot.png" },
    ],
    structured: { type: "image", file: { base64: stored, type: "image/png" } },
  };
  const { model: preview } = model(call("Read", { file_path: "/w/shot.png" }), output);
  assert.deepEqual(preview.images, [{ source: `koko://asset/${HASH}`, label: "Agent image" }]);
  assert.equal(preview.imagePath, undefined);
  assert.deepEqual(preview.files, []);
  assert.equal(preview.text, "Read image /w/shot.png");
  assert.equal(preview.binary, false);
});

test("a binary image read exposes the image path instead of the Empty file text", () => {
  const c = call("koko_read_file", { path: "shot.png" });
  const output = { content: "", encoding: null, truncated: false, binary: true, size: 4_000, version: "v1", read_only: false };
  const { preview, model: read } = model(c, output);
  assert.deepEqual(preview, { kind: "text", title: "shot.png", text: "Empty file" });
  assert.equal(read.binary, true);
  assert.equal(read.imagePath, "shot.png");
  assert.equal(read.text, "");
  assert.deepEqual(read.files, [{ name: "shot.png", size: 4_000, binary: true }]);
});

test("a Read on an image path without inline bytes still offers the machine-scoped image", () => {
  const { model: read } = model(call("Read", { file_path: "/w/shot.png" }), "Read image /w/shot.png");
  assert.equal(read.imagePath, "/w/shot.png");
  assert.deepEqual(read.images, []);
  assert.equal(read.text, "Read image /w/shot.png");
  assert.equal(read.binary, false);
});

test("a stored PDF file becomes a file preview entry, never an image", () => {
  const output = [{
    type: "document",
    source: {
      type: "base64",
      media_type: "application/pdf",
      data: { koko_media: { hash: HASH, mime: "application/pdf", size: 2_048_000 } },
    },
  }];
  const { model: read } = model(call("Read", { file_path: "/w/doc.pdf" }), output);
  assert.deepEqual(read.images, []);
  assert.deepEqual(read.files, [{
    name: "doc.pdf",
    assetId: HASH,
    mime: "application/pdf",
    size: 2_048_000,
    path: "/w/doc.pdf",
  }]);
  assert.equal(read.imagePath, undefined);
});

test("a binary non-image file read names the file and its size", () => {
  const c = call("koko_read_file", { path: "archive.zip" });
  const output = { content: "", encoding: null, truncated: false, binary: true, size: 5_120, version: "v1", read_only: false };
  const { model: read } = model(c, output);
  assert.equal(read.binary, true);
  assert.equal(read.text, "");
  assert.equal(read.imagePath, undefined);
  assert.deepEqual(read.files, [{ name: "archive.zip", path: "archive.zip", size: 5_120, binary: true }]);
});

test("text reads keep their content and never gain a file or image preview", () => {
  const { model: read } = model(call("Read", { file_path: "src/a.ts" }), {
    content: [{ type: "text", text: "   1→hello\n   2→world" }],
  });
  assert.equal(read.text, "hello\nworld");
  assert.deepEqual(read.images, []);
  assert.deepEqual(read.files, []);
  assert.equal(read.imagePath, undefined);
  assert.equal(read.binary, false);
  const empty = model(call("koko_read_file", { path: "empty.txt" }), {
    content: "",
    encoding: null,
    truncated: false,
    binary: false,
    size: 0,
    version: "v1",
    read_only: false,
  });
  assert.equal(empty.model.text, "Empty file");
  assert.deepEqual(empty.model.files, []);
  assert.equal(empty.model.imagePath, undefined);
});

test("failed reads do not pretend to have a preview", () => {
  const { model: read } = model(call("Read", { file_path: "/w/shot.png" }), { message: "not found" }, { isError: true });
  assert.equal(read.imagePath, undefined);
  assert.equal(read.binary, false);
  assert.deepEqual(read.files, []);
});

test("stringified image results and nested read_file transport are understood", () => {
  const stored = { koko_media: { hash: HASH, mime: "image/png", size: 4_000 } };
  const stringified = JSON.stringify([{ type: "image", source: { type: "base64", media_type: "image/png", data: stored } }]);
  const { model: fromString } = model(call("Read", { file_path: "/w/shot.png" }), stringified);
  assert.deepEqual(fromString.images, [{ source: `koko://asset/${HASH}`, label: "Agent image" }]);
  const wrapped = {
    contentItems: [{ type: "inputText", text: JSON.stringify({ content: "", binary: true, size: 512, path: "pic.png" }) }],
  };
  const { model: fromTransport } = model(call("koko_read_file", { path: "pic.png" }), wrapped);
  assert.equal(fromTransport.binary, true);
  assert.equal(fromTransport.imagePath, "pic.png");
  assert.equal(fromTransport.text, "");
});

test("only daemon-decoded raster extensions become image paths", () => {
  for (const path of ["a.png", "dir\\shot.JPG", "photo.jfif", "x.webp", "y.avif", "z.gif"]) assert.equal(isRasterImagePath(path), true, path);
  for (const path of ["a.svg", "a.pdf", "a.txt", "photo.png.bak", "png"]) assert.equal(isRasterImagePath(path), false, path);
});

test("mobile read previews reuse machine-scoped viewers and authorized file routes", () => {
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const work = read("../src/features/WorkRow.tsx");
  assert.match(work, /readPreviewModel/);
  assert.match(work, /<Lightbox/);
  assert.match(work, /agentImageThumbnailSource/);
  assert.match(work, /fallbackSource/);
  assert.match(work, /<ReadFiles/);
  assert.match(work, /threadImagePreviewSource/);
  const tool = read("../src/features/ToolPreview.tsx");
  assert.match(tool, /openThreadFile\(threadId, preview\.path/);
  const previews = read("../src/features/ReadPreview.tsx");
  assert.match(previews, /AttachmentTextPreview/);
  assert.match(previews, /PdfPreviewModal/);
  assert.match(previews, /machineSource/);
  assert.match(previews, /image\?path=/);
  assert.match(previews, /preview=true/);
  assert.match(previews, /rpc\("threads\.files\.resolve"[^\n]*threadMachine\(threadId\)\)/);
  assert.match(previews, /listedThread\(threadId\)\?\.project_id/);
  const pdf = read("../src/features/PdfViewer.tsx");
  assert.match(pdf, /Sharing\.shareAsync/);
  assert.match(pdf, /openMachinePage/);
  assert.match(pdf, /threads\.pdfs\.get/);
});
