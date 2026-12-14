// Quote serialization (#290): attribution per role, blockquoting, the cap.
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_QUOTE_CHARS, serializeQuoteText } from "../../../packages/koko-client/src/quoteText.ts";

test("an assistant message quotes as the assistant's earlier reply", () => {
  assert.equal(
    serializeQuoteText("the cache is warm", "assistant"),
    "Quoting the assistant's earlier reply:\n> the cache is warm",
  );
});

test("the user's own message says so, line by line", () => {
  assert.equal(
    serializeQuoteText("use the warm cache\n\nplease", "user"),
    "Quoting my own earlier message:\n> use the warm cache\n>\n> please",
  );
});

test("a long message is capped and says it was truncated", () => {
  const out = serializeQuoteText("x".repeat(MAX_QUOTE_CHARS + 500), "assistant");
  assert.ok(out.startsWith("Quoting part of the assistant's earlier reply (selection truncated):"));
  assert.ok(out.length < MAX_QUOTE_CHARS + 100);
});

import { capFileQuoteText, fileQuoteLabel, serializeFileQuote, MAX_FILE_QUOTE_LINES } from "../../../packages/koko-client/src/quoteText.ts";

test("a file quote names path and range, fenced in the file language", () => {
  assert.equal(fileQuoteLabel({ path: "src/a.ts", startLine: 3, endLine: 4 }), "src/a.ts:3-4");
  assert.equal(
    serializeFileQuote({ path: "src/a.ts", startLine: 3, endLine: 4, text: "const x = 1\nreturn x" }),
    "Quoting `src/a.ts#L3-L4` (lines 3-4):\n```typescript\nconst x = 1\nreturn x\n```",
  );
});

test("a capped file quote says it was truncated and keeps the comment outside the fence", () => {
  const many = Array.from({ length: MAX_FILE_QUOTE_LINES + 50 }, (_, i) => `line ${i + 1}`).join("\n");
  const capped = capFileQuoteText(many, 10, 10 + MAX_FILE_QUOTE_LINES + 49);
  assert.equal(capped.truncated, true);
  assert.equal(capped.endLine, 10 + MAX_FILE_QUOTE_LINES - 1);
  const out = serializeFileQuote({ path: "big.py", startLine: 10, endLine: capped.endLine, text: capped.text, truncated: true, comment: "why?" });
  assert.ok(out.includes("(selection truncated)\n\nwhy?"));
});

import { splitFileQuotes } from "../../../packages/koko-client/src/quoteText.ts";

test("a sent file quote splits out for highlighted rendering, comment stays text", () => {
  const sent = serializeFileQuote({ path: "src/a.ts", startLine: 3, endLine: 4, text: "const x = 1\nreturn x", truncated: true, comment: "why?" }) + "\n\nand this?";
  assert.deepEqual(splitFileQuotes(sent), [
    { kind: "file-quote", path: "src/a.ts", startLine: 3, endLine: 4, language: "typescript", code: "const x = 1\nreturn x", truncated: true },
    { kind: "text", text: "why?\n\nand this?" },
  ]);
  assert.deepEqual(splitFileQuotes("plain message"), [{ kind: "text", text: "plain message" }]);
});
