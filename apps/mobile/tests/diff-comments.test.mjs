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
  recheckDiffCommentsAgainstThread,
  revalidateDiffComments,
  serializeDiffComments,
  staleAgainstThreadPatch,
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

test("a turn comment goes stale when a later turn changed its added lines", () => {
  const turn = comment(PATCH, { source: "turn:9" });
  // The cumulative thread patch still shows the quoted line: current, even
  // when the block moved to another range.
  assert.equal(staleAgainstThreadPatch(turn, PATCH), turn);
  const moved = PATCH.replace("@@ -10,4 +10,4 @@", "@@ -10,4 +20,4 @@");
  assert.equal(staleAgainstThreadPatch(turn, moved), turn);
  // A later turn changed the line, or removed it outright: stale, range kept.
  const changed = staleAgainstThreadPatch(turn, PATCH.replace("+const x = 2", "+const x = 3"));
  assert.equal(changed.stale, true);
  assert.equal(changed.startLine, 11);
  assert.equal(staleAgainstThreadPatch(turn, "").stale, true);
  // A mixed quote rechecks its added lines: context lines prove nothing
  // (the cumulative patch trims them), so a changed added line goes stale
  // while a trimmed or changed context line alone does not stale it.
  const withContext = comment(PATCH, {
    source: "turn:9",
    endLine: 12,
    quoted: quoteRange(parsePatchLines(PATCH), "new", 11, 12),
  });
  const changedPatch = PATCH.replace("+const x = 2", "+const x = 3");
  assert.equal(staleAgainstThreadPatch(withContext, PATCH), withContext);
  assert.equal(staleAgainstThreadPatch(withContext, PATCH.replace(" tail\n", "")), withContext);
  assert.equal(
    staleAgainstThreadPatch(withContext, PATCH.replace(" tail", " tail changed")),
    withContext,
  );
  assert.equal(staleAgainstThreadPatch(withContext, changedPatch).stale, true);
  // Added runs split by a context line each have to survive on their own.
  const twoRuns = comment(PATCH, {
    source: "turn:9",
    endLine: 13,
    quoted: [
      { kind: "add", text: "const x = 2" },
      { kind: "ctx", text: "tail" },
      { kind: "add", text: "const y = 3" },
    ],
  });
  const bothRuns = PATCH.replace(" tail\n", " tail\n+const y = 3\n");
  assert.equal(staleAgainstThreadPatch(twoRuns, bothRuns), twoRuns);
  assert.equal(
    staleAgainstThreadPatch(twoRuns, bothRuns.replace("const y = 3", "const y = 4")).stale,
    true,
  );
  // A quote with no added lines can be absent from the cumulative patch
  // without having changed, so it is left as it is.
  const contextOnly = comment(PATCH, {
    source: "turn:9",
    startLine: 12,
    endLine: 12,
    quoted: quoteRange(parsePatchLines(PATCH), "new", 12, 12),
  });
  assert.equal(staleAgainstThreadPatch(contextOnly, ""), contextOnly);
  const removed = comment(PATCH, {
    source: "turn:9",
    side: "old",
    quoted: quoteRange(parsePatchLines(PATCH), "old", 11, 11),
  });
  assert.equal(staleAgainstThreadPatch(removed, ""), removed);
  // Already stale stays stale, and a multi-file patch for other files proves nothing.
  const stale = comment(PATCH, { source: "turn:9", stale: true });
  assert.equal(staleAgainstThreadPatch(stale, PATCH), stale);
  const other = PATCH.replaceAll("src/a.ts", "src/other.ts");
  assert.equal(staleAgainstThreadPatch(turn, PATCH + other), turn);
  assert.equal(
    staleAgainstThreadPatch(turn, other + PATCH.replaceAll("src/a.ts", "src/third.ts")),
    turn,
  );
  // The quoted line surviving in another file does not keep this comment current.
  assert.equal(staleAgainstThreadPatch(turn, changedPatch + other).stale, true);
  // A rename in the cumulative patch keeps the file: the comment follows it
  // to the new path, and a line changed under the new name still goes stale.
  const renamed = PATCH
    .replace(
      "diff --git a/src/a.ts b/src/a.ts",
      "diff --git a/src/a.ts b/src/b.ts\nsimilarity index 80%\nrename from src/a.ts\nrename to src/b.ts",
    )
    .replace("+++ b/src/a.ts", "+++ b/src/b.ts");
  const followed = staleAgainstThreadPatch(turn, renamed);
  assert.equal(followed.path, "src/b.ts");
  assert.equal(followed.stale, false);
  const renamedChanged = staleAgainstThreadPatch(
    turn,
    renamed.replace("+const x = 2", "+const x = 3"),
  );
  assert.equal(renamedChanged.path, "src/b.ts");
  assert.equal(renamedChanged.stale, true);
  // The rename is found inside a multi-file cumulative patch too.
  assert.equal(
    staleAgainstThreadPatch(turn, other + renamed.replace("+const x = 2", "+const x = 3")).stale,
    true,
  );
});

test("the queue rechecks turn comments against the thread patch only", () => {
  clearDiffComments("t2");
  queueDiffComment("t2", comment(PATCH, { id: "c1", source: "turn:9" }));
  queueDiffComment("t2", comment(PATCH, { id: "c2", source: "thread" }));
  queueDiffComment("t2", comment(PATCH, { id: "c3", source: "turn:9", path: "src/other.ts" }));
  queueDiffComment(
    "t2",
    comment(PATCH, {
      id: "c4",
      source: "turn:9",
      endLine: 12,
      quoted: quoteRange(parsePatchLines(PATCH), "new", 11, 12),
    }),
  );
  queueDiffComment(
    "t2",
    comment(PATCH, {
      id: "c5",
      source: "turn:9",
      startLine: 12,
      endLine: 12,
      quoted: quoteRange(parsePatchLines(PATCH), "new", 12, 12),
    }),
  );
  recheckDiffCommentsAgainstThread(
    "t2",
    "src/a.ts",
    PATCH.replace("+const x = 2", "+const x = 3"),
  );
  assert.deepEqual(
    diffCommentsFor("t2").map((entry) => entry.stale),
    [true, false, false, true, false],
  );
  clearDiffComments("t2");
});

test("CRLF file lines quote without carriage returns", () => {
  const crlf = PATCH
    .replace(" keep\n", " keep\r\n")
    .replace("-const x = 1\n", "-const x = 1\r\n")
    .replace("+const x = 2\n", "+const x = 2\r\n");
  assert.deepEqual(quoteRange(parsePatchLines(crlf), "new", 10, 12), [
    { kind: "ctx", text: "keep" },
    { kind: "add", text: "const x = 2" },
    { kind: "ctx", text: "tail" },
  ]);
  assert.deepEqual(quoteRange(parsePatchLines(crlf), "old", 11, 11), [
    { kind: "del", text: "const x = 1" },
  ]);
  assert.ok(parsePatchLines(crlf).every((line) => !line.raw.includes("\r") && !line.text.includes("\r")));
  // A comment quoted from the same lines without CRLF stays anchored.
  assert.equal(reanchorComment(comment(), crlf).stale, false);
});
