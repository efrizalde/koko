import { expect, test } from "bun:test";
import { diffFileOpen, setAllDiffFilesOpen, toggleDiffFileOpen } from "./generatedFiles.ts";

test("expand-all opens every listed file and leaves other entries alone", () => {
  const before = new Map([["elsewhere.ts", false]]);
  const after = setAllDiffFilesOpen(before, ["a.ts", "gen.ts"], true);
  expect(diffFileOpen(after, "a.ts", false, false)).toBe(true);
  expect(diffFileOpen(after, "gen.ts", true, true)).toBe(true);
  expect(after.get("elsewhere.ts")).toBe(false);
  expect(before.has("a.ts")).toBe(false);
});

test("a per-file toggle after expand-all wins for that file only", () => {
  const expanded = setAllDiffFilesOpen(new Map(), ["a.ts", "b.ts"], true);
  const toggled = toggleDiffFileOpen(expanded, "a.ts", false, true);
  expect(diffFileOpen(toggled, "a.ts", false, true)).toBe(false);
  expect(diffFileOpen(toggled, "b.ts", false, true)).toBe(true);
  const collapsed = setAllDiffFilesOpen(toggled, ["a.ts", "b.ts"], false);
  expect(diffFileOpen(collapsed, "b.ts", false, true)).toBe(false);
});
