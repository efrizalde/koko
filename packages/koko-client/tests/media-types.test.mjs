import assert from "node:assert/strict"
import test from "node:test"
import { uploadMediaType } from "../src/mediaTypes.ts"

test("a .jfif upload carries image/jpeg whatever the platform reported", () => {
  assert.equal(uploadMediaType("photo.jfif", "application/octet-stream"), "image/jpeg")
  assert.equal(uploadMediaType("photo.jfif"), "image/jpeg")
  assert.equal(uploadMediaType("photo.JFIF", null), "image/jpeg")
  assert.equal(uploadMediaType("C:\\Users\\a\\photo.jfif", ""), "image/jpeg")
})

test("other uploads keep the reported type, or octet-stream when none was reported", () => {
  assert.equal(uploadMediaType("photo.jpg", "image/jpeg"), "image/jpeg")
  assert.equal(uploadMediaType("photo.png", "image/png"), "image/png")
  assert.equal(uploadMediaType("notes.txt", "text/plain"), "text/plain")
  assert.equal(uploadMediaType("photo.jfif.bak", "application/octet-stream"), "application/octet-stream")
  assert.equal(uploadMediaType("archive"), "application/octet-stream")
  assert.equal(uploadMediaType("archive", ""), "application/octet-stream")
})
