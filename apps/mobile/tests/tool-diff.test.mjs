import assert from "node:assert/strict";
import test from "node:test";
import { toolDiff } from "../src/features/toolDiff.ts";

const patch = "--- /w/a.txt\n+++ /w/a.txt\n@@ -1,1 +1,1 @@\n-before\n+after\n";

test("an opened tool call draws the patch its result reports, whatever its kind", () => {
  assert.equal(toolDiff("edit", { old_string: "x", new_string: "y" }, { diff: patch, content: [] }), patch);
  assert.equal(toolDiff("other", { title: "Edit a.txt" }, { diff: patch }), patch);
});

test("without a reported patch an edit shows its input, and anything else no diff", () => {
  assert.equal(toolDiff("edit", { old_string: "x", new_string: "y" }, { diff: "  " }), "-x\n+y");
  assert.equal(toolDiff("command", { command: "ls" }, { output: "a" }), null);
});
