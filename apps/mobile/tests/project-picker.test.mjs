import assert from "node:assert/strict";
import test from "node:test";
import { FREE_CHAT_PROJECT_ID } from "../../../packages/koko-client/src/types.ts";
import { prepareSearchQuery, rankSearchMatches } from "../../../packages/koko-client/src/searchText.ts";
import { pickerProjects, projectSearch } from "../src/state/projectPicker.ts";

const projects = [
  { id: "a", name: "Café", path: "/work/one" },
  { id: "b", name: "Cafe", path: "C:\\repos\\studio" },
  { id: "c", name: "Cafe", path: "/work/東京" },
  { id: FREE_CHAT_PROJECT_ID, name: "Free chat", path: "" },
];

test("the current choice comes first without mutating space order or duplicating Free chat", () => {
  assert.deepEqual(pickerProjects(projects, "c").map(p => p.id), ["c", "a", "b"]);
  for (const id of ["missing", FREE_CHAT_PROJECT_ID, ""]) {
    assert.deepEqual(pickerProjects(projects, id), projects.slice(0, 3));
  }
  assert.equal(projects[0].id, "a");
  assert.deepEqual(pickerProjects([], "missing"), []);
});

test("cached project search preserves accent priority, paths, duplicate names and clearing", () => {
  const rows = pickerProjects(projects, "a");
  const search = projectSearch(rows);
  for (const query of ["cafe", "CaFÉ", "café", " studio ", "東京", "C:\\repos", "no such project", "work", "cafe"]) {
    const expected = rankSearchMatches(rows, p => p.name + " " + p.path, prepareSearchQuery(query));
    assert.deepEqual(search(query), expected.map(e => e.item));
  }
  assert.equal(search("   "), rows);
});

test("opening and repeated searches avoid re-reading every project path", () => {
  let reads = 0;
  const rows = Array.from({length: 1000}, (_, i) => ({
    id: String(i), name: "Studio " + i, get path() { reads++; return "/repos/" + i; },
  }));
  const search = projectSearch(rows);
  assert.equal(search("").length, 1000);
  assert.equal(reads, 0);
  for (const query of ["s", "st", "stu", "studio", "studio 9"]) search(query);
  assert.equal(reads, 1000);
});
