// Clone by address (#461): the shared wording and the address check both clients use.
import assert from "node:assert/strict"
import test from "node:test"

const { cloneStatusLine, looksLikeRepositoryAddress, supportsProjectClone, anyCloning } = await import("../src/projectClone.ts")

test("each state reads as one line", () => {
  assert.equal(cloneStatusLine({ status: "cloning", name: "api", progress: { phase: "fetching", percent: 42 } }), "Cloning 42%")
  assert.equal(cloneStatusLine({ status: "done", name: "api" }), "Added api")
  const problem = { kind: "offline", hint: "This machine couldn't reach github.com. Check its connection, then try again.", retryable: true }
  assert.equal(cloneStatusLine({ status: "failed", name: "api", problem }), problem.hint)
  assert.equal(cloneStatusLine({ status: "failed", name: "api" }), "The clone failed.")
})

test("addresses git takes pass, helpers and options do not", () => {
  for (const ok of ["https://github.com/org/repo", "git@github.com:org/repo.git", "ssh://host/org/repo", "file:///srv/repo", "/srv/repo", "C:\\repos\\koko", "C:/repos/koko", "\\\\server\\share\\koko"]) {
    assert.ok(looksLikeRepositoryAddress(ok), ok)
  }
  for (const bad of ["", "ext::sh -c x", "--upload-pack=x", "https://host/a b", "just words", "\\\\server"]) {
    assert.ok(!looksLikeRepositoryAddress(bad), bad)
  }
})

test("the entry shows only on daemons that clone, and polling stops once none runs", () => {
  assert.ok(supportsProjectClone(["projects.clone.v1"]))
  assert.ok(!supportsProjectClone(undefined))
  assert.ok(anyCloning([{ status: "done" }, { status: "cloning" }]))
  assert.ok(!anyCloning([{ status: "failed" }]))
})
