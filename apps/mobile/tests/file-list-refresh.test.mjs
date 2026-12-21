import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FILE_LIST_STALE_MS,
  reachableExpandedFolders,
  staleFileFolders,
} from "../src/state/fileListRefreshModel.ts";

const dir = (path) => ({ path, name: path, kind: "directory" });
const file = (path) => ({ path, name: path, kind: "file" });

test("a quick round trip rereads nothing, a later return rereads root and expanded", () => {
  const expanded = new Set(["src", "docs"]);
  const started = new Map([
    ["", 1_000],
    ["src", 2_000],
    ["docs", 9_000],
  ]);
  assert.deepEqual(staleFileFolders(expanded, started, 3_000), []);
  assert.deepEqual(
    staleFileFolders(expanded, started, 1_000 + FILE_LIST_STALE_MS + 1),
    [""],
  );
  assert.deepEqual(staleFileFolders(expanded, started, 20_000), [
    "",
    "src",
    "docs",
  ]);
});

test("a folder never read is due, including an empty root", () => {
  assert.deepEqual(staleFileFolders(new Set(), new Map(), 0), [""]);
  assert.deepEqual(
    staleFileFolders(new Set(["src"]), new Map([["", 0]]), 1),
    ["src"],
  );
});

test("only expanded folders still in the listing are reread", () => {
  const folders = {
    "": [dir("src"), file("README.md")],
    src: [dir("src/nested"), dir("src/collapsed")],
    "src/collapsed": [dir("src/collapsed/deep")],
  };
  const expanded = new Set([
    "src",
    "src/nested",
    "src/collapsed/deep",
    "gone",
  ]);
  assert.deepEqual(
    [...reachableExpandedFolders(folders, expanded)].sort(),
    ["src", "src/nested"],
  );
});
