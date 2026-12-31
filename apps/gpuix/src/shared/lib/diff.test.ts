import { expect, test } from "bun:test"
import { parseUnifiedDiff } from "./diff.ts"

test("removed and added lines that look like file headers stay in the hunk", () => {
  const patch = [
    "diff --git a/notes.txt b/notes.txt",
    "--- a/notes.txt",
    "+++ b/notes.txt",
    "@@ -1,2 +1,2 @@",
    "--- draft note",
    "+++ final note",
    " keep",
    "",
  ].join("\n")
  const [file] = parseUnifiedDiff(patch)
  expect(file!.additions).toBe(1)
  expect(file!.deletions).toBe(1)
  expect(file!.hunks[0]!.lines).toEqual([
    { kind: "del", text: "-- draft note", oldNo: 1, newNo: null },
    { kind: "add", text: "++ final note", oldNo: null, newNo: 1 },
    { kind: "ctx", text: "keep", oldNo: 2, newNo: 2 },
  ])
})
