import assert from "node:assert/strict"
import test from "node:test"
import { uploadMediaType } from "../src/mediaTypes.ts"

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
