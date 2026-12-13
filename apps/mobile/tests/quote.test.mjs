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
