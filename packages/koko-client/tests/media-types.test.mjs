import assert from "node:assert/strict"
import test from "node:test"
import { isPdfAttachment, isPdfFile, uploadMediaType } from "../src/mediaTypes.ts"

test("a .jfif upload carries image/jpeg when the platform reported no specific type", () => {
  assert.equal(uploadMediaType("photo.jfif", "application/octet-stream"), "image/jpeg")
  assert.equal(uploadMediaType("photo.jfif"), "image/jpeg")
  assert.equal(uploadMediaType("photo.JFIF", null), "image/jpeg")
  assert.equal(uploadMediaType("C:\\Users\\a\\photo.jfif", ""), "image/jpeg")
})

test("a known image name reported with a generic type uploads as that image type", () => {
  assert.equal(uploadMediaType("shot.png", "binary/octet-stream"), "image/png")
  assert.equal(uploadMediaType("photo.jpg", "application/unknown"), "image/jpeg")
  assert.equal(uploadMediaType("photo.jpeg", "application/octet-stream"), "image/jpeg")
  assert.equal(uploadMediaType("anim.gif", ""), "image/gif")
  assert.equal(uploadMediaType("pic.webp", null), "image/webp")
})

test("other uploads keep the reported type, or octet-stream when none was reported", () => {
  assert.equal(uploadMediaType("shot.png", "image/jpeg"), "image/jpeg", "a specific type wins over the name")
  assert.equal(uploadMediaType("mystery.bin", "binary/octet-stream"), "binary/octet-stream")
  assert.equal(uploadMediaType("photo.jpg", "image/jpeg"), "image/jpeg")
  assert.equal(uploadMediaType("photo.png", "image/png"), "image/png")
  assert.equal(uploadMediaType("notes.txt", "text/plain"), "text/plain")
  assert.equal(uploadMediaType("photo.jfif.bak", "application/octet-stream"), "application/octet-stream")
  assert.equal(uploadMediaType("archive"), "application/octet-stream")
  assert.equal(uploadMediaType("archive", ""), "application/octet-stream")
})

test("isPdfFile matches .pdf extensions case-insensitively", () => {
  assert.equal(isPdfFile("report.pdf"), true)
  assert.equal(isPdfFile("docs/SPEC.PDF"), true)
  assert.equal(isPdfFile("C:\\work\\slides.Pdf"), true)
  assert.equal(isPdfFile("report.pdf.txt"), false)
  assert.equal(isPdfFile("notes.md"), false)
  assert.equal(isPdfFile(""), false)
})

test("isPdfAttachment matches application/pdf (with parameters) or .pdf names", () => {
  assert.equal(isPdfAttachment("file.bin", "application/pdf"), true)
  assert.equal(isPdfAttachment("file.bin", "application/pdf; charset=binary"), true)
  assert.equal(isPdfAttachment("report.pdf", "application/octet-stream"), true)
  assert.equal(isPdfAttachment("", "application/pdf; name=x.pdf"), true)
  assert.equal(isPdfAttachment("", "application/zip"), false)
  assert.equal(isPdfAttachment("audio.mp3", "audio/mpeg"), false)
  assert.equal(isPdfAttachment("photo.png", "image/png"), false)
})
