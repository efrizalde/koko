import assert from "node:assert/strict";
import test from "node:test";
import { fenceRunText } from "../src/ui/markdownModel.ts";

test("a closed shell fence yields its exact body", () => {
  assert.equal(fenceRunText("```bash\nls -la\n```"), "ls -la");
  assert.equal(fenceRunText("```sh\nfor i in 1 2; do\n  echo $i\ndone\n```"), "for i in 1 2; do\n  echo $i\ndone");
  assert.equal(fenceRunText("```zsh\necho 'a  b'\n\n```"), "echo 'a  b'\n");
});

test("a fence still streaming (unclosed) never runs", () => {
  assert.equal(fenceRunText("```bash\nls -la"), null);
  assert.equal(fenceRunText("```bash\nls -la\n"), null);
});

test("non-shell fences never run", () => {
  assert.equal(fenceRunText("```python\nprint(1)\n```"), null);
  assert.equal(fenceRunText("```console\n$ ls\nfile\n```"), null);
  assert.equal(fenceRunText("```\nls\n```"), null);
});

test("an empty or same-line fence never runs", () => {
  assert.equal(fenceRunText("```bash\n\n```"), null);
  assert.equal(fenceRunText("```bash\nls```"), null);
  assert.equal(fenceRunText("plain text"), null);
});
