import test from "node:test"
import assert from "node:assert/strict"
import { commandPreview } from "../src/commandPreview.ts"
import { unwrapShellCommand } from "../src/toolActivity.ts"

const SAMPLE_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 1111111..2222222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1,3 +1,3 @@",
  " const a = 1",
  "-const b = 2",
  "+const b = 3",
].join("\n")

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

test("previews standalone git diff across global flags, prefixes, and wrappers", () => {
  for (const raw of [
    "git diff",
    "git -C repo diff",
    "git --no-pager diff",
    "git -c color.ui=always diff",
    "git.exe diff",
    "cd /repo && git diff",
    "cd /repo; git diff",
    "Set-Location 'C:\\repo'; git diff",
    "Push-Location dir; git diff",
    'cmd /c "git diff"',
    'cmd.exe /d /s /c "cd /d C:\\repo && git diff"',
    "command -v git >/dev/null 2>&1 && git diff",
    'git diff -- "a;b.ts"',
  ]) {
    const command = unwrapShellCommand(raw)
    assert.deepEqual(commandPreview(command, SAMPLE_DIFF.replace(/\n/g, "\r\n"), null), {
      kind: "text",
      title: "Changes",
      text: SAMPLE_DIFF,
      format: "diff",
    }, raw)
  }
})

test("rejects non-diff git diff output while keeping diffs that contain error lines", () => {
  for (const output of [
    "",
    " src/a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n",
    "src/a.ts\nsrc/b.ts\n",
    "M\tsrc/a.ts\n",
    "fatal: not a git repository",
  ]) {
    assert.equal(commandPreview("git diff", output, null), null, output)
  }
  const diffWithError = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,2 @@",
    "-error: old message",
    "+error: new message",
  ].join("\n")
  assert.deepEqual(commandPreview("git diff", diffWithError, null), {
    kind: "text",
    title: "Changes",
    text: diffWithError,
    format: "diff",
  })
})

test("previews git show commit diffs and leaves stat alone while routing blob reads", () => {
  const show = `commit abcdef123\nAuthor: Jane\n\n    Fix bug\n\n${SAMPLE_DIFF}`
  assert.deepEqual(commandPreview("git show abcdef123", show, null), {
    kind: "text",
    title: "Commit",
    text: show,
    format: "diff",
  })
  assert.equal(commandPreview("git show --stat abcdef123", " src/a.ts | 2 +-\n", null), null)
  assert.deepEqual(commandPreview("git show HEAD:src/a.ts", "export const a = 1\n", null), {
    kind: "read",
    path: "src/a.ts",
    startLine: 1,
    text: "export const a = 1\n",
  })
})

test("previews git show blob reads across revisions and rejects non-blobs", () => {
  const rust = "let mut found = None;\nfor line in transcript.lines() {}\n"
  for (const [raw, expectedPath] of [
    ["git show origin/main:crates/koko-drivers/src/antigravity/tools.rs", "crates/koko-drivers/src/antigravity/tools.rs"],
    ["git show :0:src/a.ts", "src/a.ts"],
    ["git show :./src/a.ts", "src/a.ts"],
    ["cd /repo && git show HEAD~1:src/a.ts", "src/a.ts"],
    ['cmd /c "git show HEAD:src/a.ts"', "src/a.ts"],
  ]) {
    assert.deepEqual(commandPreview(unwrapShellCommand(raw), rust.replace(/\n/g, "\r\n"), null), {
      kind: "read",
      path: expectedPath,
      startLine: 1,
      text: rust,
    }, raw)
  }
  for (const [command, output] of [
    ["git show HEAD:src/", "file.ts\n"],
    ["git show HEAD:dir", "tree HEAD:dir\n\nfoo.ts\n"],
    ["git show :/fix", "commit abc123\n"],
    ["git show abc123 -- src/a.ts", rust],
    ["git show abc123..def456:src/a.ts", rust],
    ["git show HEAD:src/a.ts", "fatal: path 'src/a.ts' exists on disk, but not in 'HEAD'\n"],
    ["git show HEAD:src/a.ts", ""],
    ["git show https://example.com", rust],
    ["git show C:\\repo\\a.ts", rust],
  ]) {
    assert.equal(commandPreview(command, output, null), null, `${command} :: ${output}`)
  }
})

test("supports leading dir prefixes for git status, git log, tests, and quoted args", () => {
  assert.equal(commandPreview("cd /repo && git status", "## main\n M a.ts", null).kind, "gitStatus")
  assert.equal(commandPreview("cd /repo; git log --oneline -3", "abc1234 Fix bug", null).kind, "gitLog")
  assert.equal(commandPreview('git log --format="%h | %s"', "abc1234 | Fix bug", null).kind, "gitLog")
  assert.equal(commandPreview("Set-Location C:\\repo; bun test", " 2 pass\n 0 fail", null).kind, "tests")
  for (const compound of [
    "cd /repo; git diff -- a.ts; git log --oneline -6",
    "git status && echo hi",
    "git diff | head -n 20",
  ]) {
    assert.equal(commandPreview(compound, SAMPLE_DIFF, null), null, compound)
  }
})
