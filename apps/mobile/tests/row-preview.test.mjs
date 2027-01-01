import assert from "node:assert/strict";
import test from "node:test";
import {
  ROW_PREVIEW_CHARS,
  ROW_PREVIEW_SPOKEN_CHARS,
  collapsedText,
  cutAtWord,
  latestReplyText,
  linkedPrNumbers,
  rowPreview,
  stripMarkdown,
} from "../src/state/rowPreview.ts";

test("the daemon preview is preferred and used as-is", () => {
  const preview = rowPreview({ daemonPreview: "  Fixed the login bug.  ", fallbackReply: "Something else entirely." });
  assert.equal(preview.text, "Fixed the login bug.");
  assert.equal(preview.spoken, "Fixed the login bug.");
});

test("without a daemon preview the on-device reply quotes its first line", () => {
  const preview = rowPreview({ daemonPreview: null, fallbackReply: "## Done\n\nThe **login** bug is fixed." });
  assert.equal(preview.text, "Done");
  const prose = rowPreview({ daemonPreview: null, fallbackReply: "The **login** bug is fixed.\n\nDetails follow." });
  assert.equal(prose.text, "The login bug is fixed.");
});

test("a blank daemon preview falls through to the on-device reply", () => {
  const preview = rowPreview({ daemonPreview: "   ", fallbackReply: "Still here." });
  assert.equal(preview.text, "Still here.");
});

test("no readable reply means no preview line", () => {
  assert.deepEqual(rowPreview({}), { text: null, spoken: null, prFact: null, prSpoken: null });
  assert.equal(rowPreview({ fallbackReply: "  \n\n---\n" }).text, null);
  assert.equal(rowPreview({ daemonPreview: "", fallbackReply: "" }).spoken, null);
});

test("markdown marks come off and the words stay", () => {
  assert.equal(
    stripMarkdown("# Title\n\n> Quoted **bold** and *italic* with `code` and [a link](https://example.com/x)."),
    "Title Quoted bold and italic with code and a link.",
  );
  assert.equal(stripMarkdown("- one\n- [x] two\n3. three"), "one two three");
  assert.equal(stripMarkdown("snake_case_names and 2 * 3 stay readable"), "snake_case_names and 2 * 3 stay readable");
  assert.equal(stripMarkdown("| a | b |\n| --- | --- |\n| 1 | 2 |"), "a b 1 2");
});

test("fenced code is dropped, and a code-only reply reads Code", () => {
  assert.equal(stripMarkdown("Run this:\n\n```sh\nmake it\n```\n\nThen check."), "Run this: Then check.");
  assert.equal(stripMarkdown("```\nonly code\n```"), "Code");
});

test("the preview cuts on a word boundary at the cap", () => {
  const reply = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
  const preview = rowPreview({ fallbackReply: reply });
  assert.ok(preview.text.endsWith("…"));
  assert.ok(preview.text.length <= ROW_PREVIEW_CHARS + 1);
  const kept = preview.text.slice(0, -1);
  assert.ok(reply.startsWith(kept));
  assert.equal(reply[kept.length], " ", "the cut lands between words, never inside one");
});

test("a word ending exactly at the cap stays in the cut", () => {
  assert.equal(cutAtWord("alpha beta gamma", 10), "alpha beta\u2026");
  assert.equal(cutAtWord("say hello, world again", 9), "say hello\u2026");
  // A cap inside a word still backtracks to the word before it.
  assert.equal(cutAtWord("alpha beta gamma", 9), "alpha\u2026");
  assert.equal(cutAtWord("alpha\nbeta gamma", 9), "alpha\u2026");
});

test("one unbroken word is cut hard at the cap", () => {
  const cut = cutAtWord("x".repeat(300), ROW_PREVIEW_CHARS);
  assert.equal(cut.length, ROW_PREVIEW_CHARS + 1);
  assert.ok(cut.endsWith("…"));
  assert.equal(cutAtWord("short", ROW_PREVIEW_CHARS), "short");
});

test("the spoken form is capped shorter than the shown preview", () => {
  const reply = Array.from({ length: 80 }, (_, i) => `word${i}`).join(" ");
  const preview = rowPreview({ fallbackReply: reply });
  assert.ok(preview.spoken.length <= ROW_PREVIEW_SPOKEN_CHARS + 1);
  assert.ok(preview.spoken.endsWith("…"));
  assert.ok(preview.text.startsWith(preview.spoken.slice(0, -1)));
});

test("a preview that fits the grapheme cap stays whole, emoji included", () => {
  const emoji = "🎉".repeat(60);
  assert.ok(emoji.length > ROW_PREVIEW_SPOKEN_CHARS);
  assert.equal(cutAtWord(emoji, ROW_PREVIEW_SPOKEN_CHARS), emoji);
  const words = `${"🎉".repeat(46)} done now`;
  assert.equal(cutAtWord(words, ROW_PREVIEW_SPOKEN_CHARS), words);
});

test("a collapsed message cuts on a grapheme boundary, never inside an emoji", () => {
  const text = `${"x".repeat(319)}🎉${"y".repeat(50)}`;
  assert.equal(collapsedText(text, 320, 10), `${"x".repeat(319)}🎉…`);
  assert.equal(collapsedText("short", 320, 10), null);
});

test("a short many-line message keeps its first lines, not its whole text plus an ellipsis", () => {
  const lines = Array.from({ length: 14 }, (_, i) => `line ${i + 1}`);
  assert.equal(collapsedText(lines.join("\n"), 320, 10), `${lines.slice(0, 10).join("\n")}…`);
  assert.equal(collapsedText(`${lines.slice(0, 10).join("\n")}\n`, 320, 10), null);
});

test("linked pull requests read as one number or a count", () => {
  assert.equal(rowPreview({ prNumbers: [] }).prFact, null);
  const one = rowPreview({ prNumbers: [123] });
  assert.equal(one.prFact, "#123");
  assert.equal(one.prSpoken, "Pull request 123");
  const many = rowPreview({ prNumbers: [12, 34, 56] });
  assert.equal(many.prFact, "3 PRs");
  assert.equal(many.prSpoken, "3 pull requests");
});

const assistant = (text, extra = {}) => ({ kind: "assistant", text, complete: true, origin: { kind: "root" }, ...extra });

test("the latest reply skips subagent prose, unfinished segments and tool-only turns", () => {
  const blocks = [
    assistant("First answer."),
    { kind: "tool", complete: true },
    assistant("Subagent prose.", { origin: { kind: "agent" } }),
    assistant("Still streaming", { complete: false }),
    assistant("   "),
  ];
  assert.equal(latestReplyText(blocks), "First answer.");
  assert.equal(latestReplyText([{ kind: "user" }, { kind: "tool" }]), null);
  assert.equal(latestReplyText([]), null);
});

test("linked pull-request numbers are collected once each", () => {
  const link = (owner, repo, number) => ({ kind: "pull_request", link: { owner, repo, number } });
  const blocks = [link("a", "one", 7), link("a", "one", 7), link("a", "two", 7), { kind: "assistant", text: "hi" }];
  assert.deepEqual(linkedPrNumbers(blocks), [7, 7]);
  assert.deepEqual(linkedPrNumbers([]), []);
});
