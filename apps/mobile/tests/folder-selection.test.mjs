import assert from "node:assert/strict";
import test from "node:test";
import {
  addFoldersLabel,
  additionalFoldersCap,
  folderName,
  newProjectPickLabel,
  parseInitialPaths,
  restFolders,
  toggleFolder,
} from "../src/state/folderSelection.ts";

test("ticking keeps pick order across directories and never duplicates", () => {
  let selected = toggleFolder([], "/work/api");
  selected = toggleFolder(selected, "D:\\services\\web");
  selected = toggleFolder(selected, "/work/api");
  assert.deepEqual(selected, ["D:\\services\\web"]);
  selected = toggleFolder(selected, "/work/api");
  assert.deepEqual(selected, ["D:\\services\\web", "/work/api"]);
});

test("folder names and batch labels read plainly", () => {
  assert.equal(folderName("/work/api/"), "api");
  assert.equal(folderName("C:\\dev\\web"), "web");
  assert.equal(folderName("/"), "/");
  assert.equal(addFoldersLabel(1), "Add 1 folder");
  assert.equal(addFoldersLabel(3), "Add 3 folders");
  // One pick in New project only fills the path field; it does not add yet.
  assert.equal(newProjectPickLabel(1), "Use this folder");
  assert.equal(newProjectPickLabel(3), "Add 3 folders");
  // The cap counts additional folders only; Main sits on top of it.
  assert.equal(additionalFoldersCap(63), "A project can have up to 63 additional folders.");
});

test("the rest of a batch is everything except Main", () => {
  assert.deepEqual(restFolders(["/a", "/b", "/c"], "/b"), ["/a", "/c"]);
});

test("initial paths survive the route param and malformed values read as none", () => {
  assert.deepEqual(parseInitialPaths(JSON.stringify(["/a", "/b", "/a", 3, "", "   "])), ["/a", "/b"]);
  assert.deepEqual(parseInitialPaths(undefined), []);
  assert.deepEqual(parseInitialPaths("not json"), []);
  assert.deepEqual(parseInitialPaths(JSON.stringify({ path: "/a" })), []);
});
