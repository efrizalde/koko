import assert from "node:assert/strict";
import test from "node:test";
import {
  changedFileMatch,
  latestTurnDiff,
  normalizeDiffPath,
} from "../src/fileDiffMatch.ts";

const files = [
  { path: "src/a.ts", old_path: null },
  { path: "src/b.ts", old_path: "src/old-b.ts" },
  { path: "docs/readme.md" },
  { path: "src/util.test.ts" },
];

test("an exact path matches however it was spelled, renamed files by their old name", () => {
  assert.equal(changedFileMatch(files, "src/a.ts").file.path, "src/a.ts");
  assert.equal(changedFileMatch(files, "./src//a.ts").exact, true);
  assert.equal(changedFileMatch(files, "src\\a.ts").file.path, "src/a.ts");
  assert.equal(changedFileMatch(files, "docs/../src/a.ts").file.path, "src/a.ts");
  assert.equal(changedFileMatch(files, "src/old-b.ts").file.path, "src/b.ts");
  assert.equal(normalizeDiffPath("./src//a.ts"), "src/a.ts");
});

test("a bare name matches only the one changed file that ends with it", () => {
  assert.equal(changedFileMatch(files, "a.ts").file.path, "src/a.ts");
  assert.equal(changedFileMatch(files, "readme.md").file.path, "docs/readme.md");
  const ambiguous = [...files, { path: "lib/a.ts" }];
  assert.deepEqual(changedFileMatch(ambiguous, "a.ts"), { kind: "ambiguous" });
  // The exact path still wins over the other file with the same name.
  assert.equal(changedFileMatch(ambiguous, "lib/a.ts").file.path, "lib/a.ts");
});

test("an absolute path matches the longest changed path it ends with", () => {
  const withRoot = [...files, { path: "a.ts" }];
  assert.equal(changedFileMatch(withRoot, "/repo/src/a.ts").file.path, "src/a.ts");
  assert.equal(changedFileMatch(withRoot, "/repo/a.ts").file.path, "a.ts");
  assert.deepEqual(changedFileMatch(files, "/elsewhere/src/unchanged.ts"), { kind: "none" });
});

test("an unchanged file has no diff to open", () => {
  assert.deepEqual(changedFileMatch(files, "src/unchanged.ts"), { kind: "none" });
  assert.deepEqual(changedFileMatch(files, ""), { kind: "none" });
  assert.deepEqual(changedFileMatch([], "src/a.ts"), { kind: "none" });
});

test("the latest changing turn wins, including a test file a filter would hide", () => {
  const turns = [
    { turnId: "new", files: [{ path: "src/util.test.ts" }] },
    { turnId: "old", files: [{ path: "src/a.ts" }, { path: "src/util.test.ts" }] },
  ];
  assert.equal(latestTurnDiff(turns, "src/util.test.ts").turnId, "new");
  assert.equal(latestTurnDiff(turns, "a.ts").turnId, "old");
  assert.equal(latestTurnDiff(turns, "src/unchanged.ts"), null);
});

test("an ambiguous or truncated turn stops the search instead of guessing", () => {
  const ambiguous = [
    { turnId: "new", files: [{ path: "src/a.ts" }, { path: "lib/a.ts" }] },
    { turnId: "old", files: [{ path: "src/a.ts" }] },
  ];
  assert.equal(latestTurnDiff(ambiguous, "a.ts"), null);
  const truncated = [
    { turnId: "new", files: [{ path: "src/other.ts" }], truncated: true },
    { turnId: "old", files: [{ path: "src/a.ts" }] },
  ];
  assert.equal(latestTurnDiff(truncated, "src/a.ts"), null);
  // An exact match inside a truncated list is still certain.
  const exactTruncated = [
    { turnId: "new", files: [{ path: "src/a.ts" }], truncated: true },
    { turnId: "old", files: [{ path: "src/a.ts" }] },
  ];
  assert.equal(latestTurnDiff(exactTruncated, "src/a.ts").turnId, "new");
  assert.equal(latestTurnDiff(exactTruncated, "a.ts"), null);
});
