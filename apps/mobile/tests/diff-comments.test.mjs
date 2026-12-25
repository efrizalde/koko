import assert from "node:assert/strict";
import test from "node:test";
import {
  clearDiffComments,
  diffCommentLabel,
  diffCommentsFor,
  parsePatchLines,
  queueDiffComment,
  quoteRange,
  reanchorComment,
  revalidateDiffComments,
  serializeDiffComments,
  staleDiffComments,
} from "../src/state/diffCommentModel.ts";

const PATCH = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,4 +10,4 @@",
  " keep",
  "-const x = 1",
  "+const x = 2",
  " tail",
  "",
].join("\n");

const comment = (patch = PATCH, overrides = {}) => ({
  id: "c1",
  path: "src/a.ts",
  side: "new",
  startLine: 11,
  endLine: 11,
  quoted: quoteRange(parsePatchLines(patch), "new", 11, 11),
  text: "Why 2?",
  stale: false,
  source: "thread",
  ...overrides,
});

test("patch lines number each side and headers stay unnumbered", () => {
  const lines = parsePatchLines(PATCH);
  const numbered = lines.filter((line) => line.oldNo != null || line.newNo != null);
  assert.deepEqual(
    numbered.map((line) => [line.kind, line.oldNo, line.newNo, line.text]),
    [
      ["ctx", 10, 10, "keep"],
      ["del", 11, null, "const x = 1"],
      ["add", null, 11, "const x = 2"],
      ["ctx", 12, 12, "tail"],
    ],
  );
  assert.ok(lines.filter((line) => line.kind === "header" || line.kind === "hunk").every((line) => line.oldNo == null && line.newNo == null));
});

test("a range quotes exactly its lines on its side", () => {
  const lines = parsePatchLines(PATCH);
  assert.deepEqual(quoteRange(lines, "new", 10, 12), [
    { kind: "ctx", text: "keep" },
    { kind: "add", text: "const x = 2" },
    { kind: "ctx", text: "tail" },
  ]);
  assert.deepEqual(quoteRange(lines, "old", 11, 11), [{ kind: "del", text: "const x = 1" }]);
  assert.equal(diffCommentLabel(comment()), "src/a.ts:11");
  assert.equal(
    diffCommentLabel({ path: "src/a.ts", side: "old", startLine: 11, endLine: 12 }),
    "src/a.ts:11-12 (removed lines)",
  );
});

test("refreshing the same diff keeps the anchor, a moved block follows", () => {
  assert.equal(reanchorComment(comment(), PATCH).stale, false);
  const moved = PATCH.replace("@@ -10,4 +10,4 @@", "@@ -20,4 +20,4 @@");
  const followed = reanchorComment(comment(), moved);
  assert.equal(followed.stale, false);
  assert.equal(followed.startLine, 21);
});

test("changed quoted lines mark the comment stale, never re-pointed", () => {
  const changed = PATCH.replace("+const x = 2", "+const x = 3");
  const stale = reanchorComment(comment(), changed);
  assert.equal(stale.stale, true);
  assert.equal(stale.startLine, 11);
});

test("a renamed file keeps its comment under the new path", () => {
  const renamed = [
    "diff --git a/src/a.ts b/src/b.ts",
    "rename from src/a.ts",
    "rename to src/b.ts",
    "--- a/src/a.ts",
    "+++ b/src/b.ts",
    "@@ -10,4 +10,4 @@",
    " keep",
    "-const x = 1",
    "+const x = 2",
    " tail",
    "",
  ].join("\n");
  const followed = reanchorComment(comment(), renamed);
  assert.equal(followed.path, "src/b.ts");
  assert.equal(followed.stale, false);
});

test("composer insertion is one structured block per comment", () => {
  const text = serializeDiffComments([comment(), comment(PATCH, { id: "c2", stale: true })]);
  assert.match(text, /Review comment on `src\/a\.ts#L11` \(line 11\):\n```diff\n\+const x = 2\n```\n\nWhy 2\?/);
  assert.match(text, /refers to code that has changed since/);
  assert.match(text, /Do not resolve or reply to the comments; I will resolve them\.$/);
});

test("the queue revalidates only its own source and file", () => {
  clearDiffComments("t1");
  queueDiffComment("t1", comment());
  queueDiffComment("t1", comment(PATCH, { id: "c2", source: "turn:9" }));
  const changed = PATCH.replace("+const x = 2", "+const x = 3");
  revalidateDiffComments("t1", "src/a.ts", "thread", changed);
  const held = diffCommentsFor("t1");
  assert.equal(held.find((c) => c.id === "c1").stale, true);
  assert.equal(held.find((c) => c.id === "c2").stale, false);
  staleDiffComments("t1", "turn:9");
  assert.equal(diffCommentsFor("t1").find((c) => c.id === "c2").stale, true);
  clearDiffComments("t1");
  assert.deepEqual(diffCommentsFor("t1"), []);
});
