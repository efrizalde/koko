import test from "node:test";
import assert from "node:assert/strict";
import { absoluteFileLinks, unlinkFileLinks } from "../src/outsideLinks.ts";

const text = [
  "Plan: [plan.md](/tmp/claude/scratch/plan.md:12) and [src](src/main.rs) and [site](https://example.com/x).",
  "![shot](/tmp/shot.png) and [again](</tmp/claude/scratch/plan.md#L3>).",
  "```md",
  "[example](/tmp/in-code.md)",
  "```",
].join("\n");

test("absolute file links are collected once, outside code, without images or web links", () => {
  assert.deepEqual(absoluteFileLinks(text), ["/tmp/claude/scratch/plan.md"]);
  assert.deepEqual(absoluteFileLinks("[a](C:/Users/me/a.txt) [b](file:///tmp/b.txt)"), ["C:/Users/me/a.txt", "/tmp/b.txt"]);
  assert.deepEqual(absoluteFileLinks("no links here"), []);
});

test("links to files a client cannot open show as plain text", () => {
  const out = unlinkFileLinks(text, new Set(["/tmp/claude/scratch/plan.md"]));
  assert.equal(out.split("\n")[0], "Plan: plan.md and [src](src/main.rs) and [site](https://example.com/x).");
  assert.equal(out.split("\n")[1], "![shot](/tmp/shot.png) and again.");
  assert.equal(out.split("\n")[3], "[example](/tmp/in-code.md)");
  assert.equal(unlinkFileLinks(text, new Set()), text);
});

test("links written inside inline code are source text, not file links", () => {
  const inline = "Use `[plan](/tmp/plan.md)` and ``a ` [draft](/tmp/draft.md)`` here, but [real](/tmp/real.md) counts.";
  assert.deepEqual(absoluteFileLinks(inline), ["/tmp/real.md"]);
  assert.equal(
    unlinkFileLinks(inline, new Set(["/tmp/plan.md", "/tmp/draft.md", "/tmp/real.md"])),
    "Use `[plan](/tmp/plan.md)` and ``a ` [draft](/tmp/draft.md)`` here, but real counts.",
  );
  assert.deepEqual(absoluteFileLinks("a stray ` tick, then [real](/tmp/real.md)"), ["/tmp/real.md"]);
});

test("a title or balanced parentheses do not hide or cut a file link", () => {
  assert.deepEqual(absoluteFileLinks('[plan](/tmp/plan.md "Plan")'), ["/tmp/plan.md"]);
  assert.deepEqual(absoluteFileLinks("[plan](</tmp/my plan.md> 'Plan')"), ["/tmp/my plan.md"]);
  assert.deepEqual(absoluteFileLinks("[a](/tmp/a_(b).md) [real](/tmp/real.md)"), ["/tmp/a_(b).md", "/tmp/real.md"]);
  assert.deepEqual(absoluteFileLinks('[a](/tmp/a_\\(b\\).md "Plan (draft)")'), ["/tmp/a_(b).md"]);
  assert.equal(
    unlinkFileLinks('[a](/tmp/a_(b).md "Plan") end', new Set(["/tmp/a_(b).md"])),
    "a end",
  );
});

test("a fence line with words after it does not close the block", () => {
  const fenced = ["```md", "[a](/tmp/a.md)", "```md", "[b](/tmp/b.md)", "```", "[real](/tmp/real.md)"].join("\n");
  assert.deepEqual(absoluteFileLinks(fenced), ["/tmp/real.md"]);
});
