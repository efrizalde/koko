import test from "node:test"
import assert from "node:assert/strict"
import { commandPreview } from "../src/commandPreview.ts"

test("parses git status and log", () => {
  assert.deepEqual(commandPreview("git status --porcelain -b", "## main\n M src/a.ts\nR  old -> new\n?? C:\\tmp\\x", null), {
    kind: "gitStatus",
    branch: "main",
    files: [
      { path: "src/a.ts", status: " M" },
      { path: "new", oldPath: "old", status: "R " },
      { path: "C:\\tmp\\x", status: "??" },
    ],
  })
  assert.equal(
    commandPreview("git log", "commit abcdef123\nAuthor: Jane\nDate: today\n\n    Fix it", null).commits[0].message,
    "Fix it",
  )
  assert.equal(commandPreview("git status && echo hi", "## main", null), null)
  assert.equal(commandPreview("git status", "fatal: not a git repository", null), null)
})

test("an arrow in a file name is not a rename", () => {
  const porcelain = commandPreview(
    "git status --porcelain -b",
    "## main\n M notes -> draft.md\n?? plan -> final.txt\nR  old.txt -> new -> final.txt\nC  src.txt -> copy -> v2.txt",
    null,
  )
  assert.deepEqual(porcelain.files, [
    { path: "notes -> draft.md", status: " M" },
    { path: "plan -> final.txt", status: "??" },
    { path: "new -> final.txt", oldPath: "old.txt", status: "R " },
    { path: "copy -> v2.txt", oldPath: "src.txt", status: "C " },
  ])
  const human = commandPreview(
    "git status",
    "On branch main\nChanges not staged for commit:\n\tmodified: notes -> draft.md\nUntracked files:\n\tplan -> final.txt\n",
    null,
  )
  assert.deepEqual(human.files, [
    { path: "notes -> draft.md", status: "modified" },
    { path: "plan -> final.txt", status: "??" },
  ])
})

test("handles human status instructions and untracked files", () => {
  const status = commandPreview(
    "git status",
    "On branch main\nChanges not staged for commit:\n   use git add to stage\n\tmodified: src/a.ts\nUntracked files:\n  (use git add)\n\tnew file.txt\n",
    null,
  )
  assert.deepEqual(status.files, [
    { path: "src/a.ts", status: "modified" },
    { path: "new file.txt", status: "??" },
  ])
})

test("recognizes runner summaries and consecutive failures", () => {
  const bun = commandPreview("bun test", "(fail) first\n  detail\n(fail) second\n  detail\n2 fail", null)
  assert.equal(bun.failures.length, 2)
  assert.equal(commandPreview("node --test", "✖ first\n# fail 1", null).failures.length, 1)
  assert.equal(commandPreview("cargo nextest run", "Summary [ 0.1s] 3 tests run: 2 passed, 1 failed, 0 skipped", null).failed, 1)
  assert.equal(commandPreview("pytest -q", "2 passed in 0.12s", null).passed, 2)
  const cargo = commandPreview(
    "cargo test",
    "test result: ok. 2 passed; 0 failed; 1 ignored\ntest result: FAILED. 3 passed; 1 failed; 0 ignored",
    null,
  )
  assert.deepEqual([cargo.passed, cargo.failed, cargo.skipped], [5, 1, 1])
  assert.equal(commandPreview("npx jest", "Tests: 2 failed, 5 passed, 7 total", null).passed, 5)
  assert.equal(commandPreview("bun test", "running 5 passed tests", null), null)
  assert.equal(commandPreview("echo hello", "2 passed", null), null)
})

test("reads through charset designations and mixed line endings", () => {
  assert.deepEqual(commandPreview("git status", "\u001b(B## main\r\n M file.ts\r?? new.ts\n", null), {
    kind: "gitStatus",
    branch: "main",
    files: [
      { path: "file.ts", status: " M" },
      { path: "new.ts", status: "??" },
    ],
  })
})
