import assert from "node:assert/strict";
import test from "node:test";
import { linkifyBareUrls, repairTables, resolveWikiLinks, splitAlerts } from "../src/mdDialects.ts";

// A closing fence carries no info string: a ```ts line inside a fence is
// code, not the end of it, so dialect transforms stay off until the real
// close. The same rule tableCopy and fileRefs already apply.
test("a fence line with an info string does not close the fence", () => {
  const alert = "```md\n> [!NOTE]\n> example\n```ts\n> [!WARNING]\n> still code\n```";
  assert.deepEqual(splitAlerts(alert), [{ kind: "text", text: alert }]);

  const wiki = "```\n[[Note]]\n```ts\n[[Other]]\n```";
  assert.equal(resolveWikiLinks(wiki, (target) => `/${target}`), wiki);

  const table = "```\nx\n```md\n| A | B |\n| - |\n| 1 | 2 |\n```\n\nafter";
  assert.equal(repairTables(table), table);

  const url = "```\nx\n```md\nsee https://example.com/a。\n```";
  assert.equal(linkifyBareUrls(url, { all: true }), url);
});

test("a backtick fence whose info string holds a backtick is prose", () => {
  const text = "```code `x` more\n> [!NOTE]\n> hi";
  assert.deepEqual(splitAlerts(text), [
    { kind: "text", text: "```code `x` more" },
    { kind: "alert", alert: "note", body: "hi" },
  ]);
});

test("a plain closing fence still closes, and transforms resume after it", () => {
  const text = "```\n> [!NOTE]\n```\n> [!TIP]\n> after";
  assert.deepEqual(splitAlerts(text), [
    { kind: "text", text: "```\n> [!NOTE]\n```" },
    { kind: "alert", alert: "tip", body: "after" },
  ]);
});
