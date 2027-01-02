import assert from "node:assert/strict";
import test from "node:test";
import {
  COLORBLIND_DIFF_COLORS,
  diffPaletteColors,
  hideWhitespaceOnlyPatch,
  normalizeDiffDisplay,
  serializeDiffDisplay,
  whitespaceHiddenLabel,
} from "../src/state/diffDisplayModel.ts";

const PATCH = [
  "diff --git a/a.ts b/a.ts",
  "--- a/a.ts",
  "+++ b/a.ts",
  "@@ -1,2 +1,2 @@",
  " keep",
  "-  const x = 1",
  "+    const x = 1",
  "@@ -5,2 +5,2 @@",
  " keep",
  "-const y = 1",
  "+const y = 2",
  "",
].join("\n");

test("whitespace-only hunks hide, real changes and headers stay", () => {
  const result = hideWhitespaceOnlyPatch(PATCH);
  assert.equal(result.hiddenHunks, 1);
  assert.equal(result.whitespaceOnly, false);
  assert.match(result.text, /diff --git a\/a\.ts/);
  assert.doesNotMatch(result.text, /const x/);
  assert.match(result.text, /\+const y = 2/);
});

test("a whitespace-only patch keeps its headers and says so", () => {
  const only = PATCH.split("@@ -5")[0];
  const result = hideWhitespaceOnlyPatch(only);
  assert.equal(result.hiddenHunks, 1);
  assert.equal(result.whitespaceOnly, true);
  assert.match(result.text, /\+\+\+ b\/a\.ts/);
  assert.doesNotMatch(result.text, /@@/);
});

test("a bare tool diff is one implicit hunk", () => {
  assert.deepEqual(hideWhitespaceOnlyPatch("-  x\n+    x"), {
    text: "",
    hiddenHunks: 1,
    hiddenLines: 0,
    whitespaceOnly: true,
  });
  const real = hideWhitespaceOnlyPatch("-x\n+y");
  assert.equal(real.text, "-x\n+y");
  assert.equal(real.hiddenHunks, 0);
});

test("binary and header-only patches pass through untouched", () => {
  const binary = "diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n";
  assert.deepEqual(hideWhitespaceOnlyPatch(binary), {
    text: binary,
    hiddenHunks: 0,
    hiddenLines: 0,
    whitespaceOnly: false,
  });
  assert.deepEqual(hideWhitespaceOnlyPatch(""), {
    text: "",
    hiddenHunks: 0,
    hiddenLines: 0,
    whitespaceOnly: false,
  });
});

test("multi-file patches filter each file on its own", () => {
  const second = PATCH.replaceAll("a.ts", "b.ts");
  const result = hideWhitespaceOnlyPatch(PATCH + second);
  assert.equal(result.hiddenHunks, 2);
  assert.equal(result.whitespaceOnly, false);
  assert.match(result.text, /b\.ts/);
});

test("stored settings read back defensively and round-trip", () => {
  assert.deepEqual(normalizeDiffDisplay(undefined), { palette: "default", hideWhitespace: false });
  assert.deepEqual(normalizeDiffDisplay("not json"), { palette: "default", hideWhitespace: false });
  assert.deepEqual(normalizeDiffDisplay({ palette: "neon", hideWhitespace: "yes" }), {
    palette: "default",
    hideWhitespace: false,
  });
  const chosen = { palette: "colorblind", hideWhitespace: true };
  assert.deepEqual(normalizeDiffDisplay(serializeDiffDisplay(chosen)), chosen);
});

test("the colorblind palette swaps hues, the default keeps the theme's", () => {
  const theme = { add: "#008A38", del: "#BA2623" };
  assert.deepEqual(diffPaletteColors("default", theme), theme);
  assert.deepEqual(diffPaletteColors("colorblind", theme), { ...COLORBLIND_DIFF_COLORS });
  assert.notEqual(COLORBLIND_DIFF_COLORS.add, COLORBLIND_DIFF_COLORS.del);
});

test("whitespace-only lines inside a mixed hunk read as context", () => {
  const mixed = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,4 +1,4 @@",
    " const a = 1",
    "-  indented()",
    "-const b = 2",
    "+    indented()",
    "+const b = 3",
    " const c = 4",
    "",
  ].join("\n");
  const result = hideWhitespaceOnlyPatch(mixed);
  assert.equal(result.hiddenHunks, 0);
  assert.equal(result.hiddenLines, 1);
  assert.equal(result.whitespaceOnly, false);
  assert.match(result.text, /^     indented\(\)$/m);
  assert.doesNotMatch(result.text, /^-  indented/m);
  assert.match(result.text, /^-const b = 2$/m);
  assert.match(result.text, /^\+const b = 3$/m);
  // A bare mixed tool diff gets the same treatment.
  const bare = hideWhitespaceOnlyPatch("-  x\n-y\n+    x\n+z");
  assert.equal(bare.hiddenLines, 1);
  assert.equal(bare.text, "     x\n-y\n+z");
  assert.equal(whitespaceHiddenLabel(0, 1), "1 whitespace-only line hidden.");
  assert.equal(
    whitespaceHiddenLabel(1, 2),
    "1 whitespace-only hunk and 2 whitespace-only lines hidden.",
  );
  assert.equal(whitespaceHiddenLabel(0, 0), null);
});

test("a whitespace-only last line hides past its no-newline marker", () => {
  const mixed = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -2,2 +2,2 @@",
    "-const b = 2",
    "+const b = 3",
    "-  last()",
    "\\ No newline at end of file",
    "+    last()",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  const result = hideWhitespaceOnlyPatch(mixed);
  assert.equal(result.hiddenHunks, 0);
  assert.equal(result.hiddenLines, 1);
  assert.match(result.text, /^     last\(\)$/m);
  assert.doesNotMatch(result.text, /^-  last/m);
  assert.doesNotMatch(result.text, /^\+    last/m);
  assert.match(result.text, /^-const b = 2$/m);
  assert.match(result.text, /^\+const b = 3$/m);
  assert.equal(result.text.match(/No newline at end of file/g)?.length, 1);
});
