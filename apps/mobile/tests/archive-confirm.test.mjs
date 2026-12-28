import assert from "node:assert/strict";
import test from "node:test";
import { archiveConfirmMessage, archiveTitleLine } from "../src/state/archiveConfirm.ts";

test("the archive confirmation names the thread, with and without children", () => {
  assert.equal(
    archiveConfirmMessage("Fix the login redirect", 0),
    "“Fix the login redirect”\n\nYou can find it in the Archived filter in Threads.",
  );
  const withChildren = archiveConfirmMessage("Fix the login redirect", 3);
  assert.ok(withChildren.startsWith("“Fix the login redirect”"), withChildren);
  assert.match(withChildren, /3 finished child threads will archive with it/);
  assert.match(archiveConfirmMessage("Solo", 1), /1 finished child thread will archive with it/);
});

test("a long title truncates to one bounded line", () => {
  const line = archiveTitleLine(`  ${"word ".repeat(40)}\nnext  `);
  assert.ok(!line.includes("\n"));
  assert.ok(line.length <= 80, line);
  assert.ok(line.endsWith("…"));
  assert.equal(archiveTitleLine("  spaced   out  "), "spaced out");
  assert.equal(archiveConfirmMessage("", 0), "You can find it in the Archived filter in Threads.");
});

test("a long title never splits a character at the cut", () => {
  const family = "👨‍👩‍👧‍👦";
  assert.equal(archiveTitleLine(`${"a".repeat(78)}${family}bc`), `${"a".repeat(78)}${family}…`);
  assert.equal(archiveTitleLine(family.repeat(40)), family.repeat(40));
});
