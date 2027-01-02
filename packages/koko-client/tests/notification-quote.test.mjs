import assert from "node:assert/strict";
import test from "node:test";
import {
  DONE_GENERIC_BODY,
  NOTIFICATION_QUOTE_CHARS,
  doneNotificationBody,
  firstLineQuote,
  scrubSecrets,
  truncateQuote,
} from "../src/notificationQuote.ts";

test("a plain first line quotes as-is", () => {
  assert.equal(firstLineQuote("Fixed the login bug.\n\nDetails follow."), "Fixed the login bug.");
});

test("markdown marks strip from the quoted line", () => {
  assert.equal(
    firstLineQuote("I **fixed** the `login` bug in [auth.rs](src/auth.rs#L4) and ~~removed~~ _old_ code."),
    "I fixed the login bug in auth.rs and removed old code.",
  );
});

test("a heading first line quotes its text", () => {
  assert.equal(firstLineQuote("## Done\n\nThe login bug is fixed."), "Done");
  assert.equal(firstLineQuote("# C#\n\nThe parser is fixed."), "C#");
  assert.equal(firstLineQuote("## F# and C# ##"), "F# and C#");
  assert.equal(firstLineQuote("## Done ##"), "Done");
});

test("blank lines, rules and quotes before the first text line are skipped", () => {
  assert.equal(firstLineQuote("\n\n---\n> All **green** now."), "All green now.");
});

test("a leading code fence is skipped for the prose after it", () => {
  assert.equal(firstLineQuote("```rust\nfn main() {}\n```\n\nThe build passes."), "The build passes.");
});

test("a code-only reply has no quote and keeps the generic body", () => {
  assert.equal(firstLineQuote("```\nonly code\n```"), null);
  assert.equal(doneNotificationBody("```\nonly code\n```"), DONE_GENERIC_BODY);
});

test("empty and structure-only replies keep the generic body", () => {
  assert.equal(firstLineQuote(""), null);
  assert.equal(firstLineQuote("  \n\n---\n"), null);
  assert.equal(doneNotificationBody(null), DONE_GENERIC_BODY);
  assert.equal(doneNotificationBody(undefined), DONE_GENERIC_BODY);
  assert.equal(doneNotificationBody(""), DONE_GENERIC_BODY);
});

test("a table-first reply quotes its header cells, separators skipped", () => {
  assert.equal(firstLineQuote("| Name | Value |\n|---|---|\n| a | b |"), "Name Value");
});

test("list and task markers strip", () => {
  assert.equal(firstLineQuote("- [x] Shipped the fix"), "Shipped the fix");
  assert.equal(firstLineQuote("1. First step done"), "First step done");
});

test("a long line cuts at a sentence boundary in the second half", () => {
  const line = `${"word ".repeat(20)}done. ${"more ".repeat(30)}`;
  const quote = firstLineQuote(line);
  assert.ok(quote.endsWith("done."), quote);
  assert.ok(!quote.endsWith("…"), quote);
});

test("a long line without a sentence end cuts on a word with an ellipsis", () => {
  const quote = firstLineQuote("word ".repeat(60));
  assert.ok(quote.endsWith("word…"), quote);
  assert.ok([...quote].length <= NOTIFICATION_QUOTE_CHARS + 1, quote);
});

test("a version number is not a sentence boundary", () => {
  const line = `Released v0.1.10 with ${"many ".repeat(40)}fixes`;
  const quote = firstLineQuote(line);
  assert.ok(quote.startsWith("Released v0.1.10 with"), quote);
  assert.ok(quote.endsWith("…"), quote);
});

test("an unbroken long line cuts at the cap without splitting a grapheme", () => {
  const quote = firstLineQuote("🇯🇵".repeat(200));
  assert.equal(quote, `${"🇯🇵".repeat(NOTIFICATION_QUOTE_CHARS)}…`);
});

test("truncateQuote leaves fitting text untouched", () => {
  assert.equal(truncateQuote("Short and sweet.", 140), "Short and sweet.");
});

test("well-known credential shapes are scrubbed from the quote", () => {
  assert.equal(firstLineQuote("Rotated the key sk-abcdefghijklmnopqrstuvwx today."), "Rotated the key … today.");
  assert.equal(scrubSecrets("token ghp_1234567890abcdefghij done"), "token … done");
  assert.equal(scrubSecrets("-----BEGIN PRIVATE KEY-----"), "…");
});

test("ordinary prose about tokens and keys reads untouched", () => {
  assert.equal(firstLineQuote("Fixed the token refresh and the api key rotation."), "Fixed the token refresh and the api key rotation.");
});
