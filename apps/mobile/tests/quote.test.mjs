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

import {
  addQuoteToDraft,
  makeQuoteChip,
  MAX_QUOTE_CHIPS,
  quoteChipLabel,
  quoteChipPreview,
  quoteChipsFor,
  removeQuoteChip,
  savedExcerptSelection,
  selectedCodeLanguage,
  selectedQuoteText,
  restoreQuoteChips,
  serializeQuoteChips,
  setQuoteChipComment,
  takeQuoteChips,
} from "../src/state/quoteChipsModel.ts";

const source = (seq) => ({
  threadId: "thread-1",
  seq,
  messageId: `msg-${seq}`,
  turnId: `turn-${seq}`,
  role: "assistant",
});

test("a long-pressed message becomes a chip naming its source", () => {
  const chip = makeQuoteChip("  the cache is warm\nso this is fast  ", source(7));
  assert.equal(chip.text, "the cache is warm\nso this is fast");
  assert.equal(chip.truncated, false);
  assert.equal(chip.sourceSeq, 7);
  assert.equal(quoteChipLabel(chip), "Assistant reply");
  assert.equal(quoteChipPreview(chip.text), "the cache is warm");
  assert.equal(makeQuoteChip("   ", source(7)), null);
});

test("a chip preview clips on a grapheme boundary, never inside an emoji", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}";
  assert.equal(quoteChipPreview(`${"a".repeat(62)}${family} and more words`), `${"a".repeat(62)}${family}…`);
  assert.equal(quoteChipPreview("e\u0301".repeat(70)), `${"e\u0301".repeat(63)}…`);
  assert.equal(quoteChipPreview("\u{1F44D}".repeat(64)), "\u{1F44D}".repeat(64));
  assert.equal(quoteChipPreview("x".repeat(70)), `${"x".repeat(63)}…`);
});

test("chips serialize attributed and blockquoted, comment outside the quote", () => {
  const chip = { ...makeQuoteChip("the cache is warm", source(7)), comment: "this claim is wrong" };
  const own = makeQuoteChip("use the warm cache", { ...source(3), role: "user" });
  assert.equal(
    serializeQuoteChips([chip, own]),
    "Quoting the assistant's earlier reply:\n> the cache is warm\n\nthis claim is wrong\n\n" +
      "Quoting my own earlier message:\n> use the warm cache",
  );
  assert.equal(serializeQuoteChips([]), "");
});

test("a capped chip says truncated on its face and when sent", () => {
  const chip = makeQuoteChip("x".repeat(MAX_QUOTE_CHARS + 500), source(9));
  assert.equal(chip.truncated, true);
  assert.equal(chip.text.length, MAX_QUOTE_CHARS);
  assert.equal(quoteChipLabel(chip), "Assistant reply · truncated");
  assert.ok(serializeQuoteChips([chip]).startsWith(
    "Quoting part of the assistant's earlier reply (selection truncated):",
  ));
});

test("a selection picks its part, clamped and trimmed", () => {
  const text = "the cache is warm\nso this is fast";
  assert.equal(selectedQuoteText(text, { start: 4, end: 9 }), "cache");
  assert.equal(selectedQuoteText(text, { start: 9, end: 4 }), "cache");
  assert.equal(selectedQuoteText(text, { start: -5, end: 999 }), text);
  assert.equal(selectedQuoteText(text, { start: 3, end: 4 }), "");
  assert.equal(selectedQuoteText(text, { start: 5, end: 5 }), "");
});

test("a selection inside a fenced block names its language for Save to note", () => {
  const text = "Try this:\n\n```rust\nlet warm = true;\nship(warm);\n```\n\nThen rest.";
  const at = (part) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length });
  assert.equal(selectedCodeLanguage(text, at("let warm = true;\nship(warm);")), "rust");
  assert.equal(selectedCodeLanguage(text, at("warm = true")), "rust", "mid-line edges still count");
  assert.equal(selectedCodeLanguage(text, at("ship(warm);")), "rust");
  assert.equal(selectedCodeLanguage(text, at("Then rest.")), null, "prose is not code");
  assert.equal(selectedCodeLanguage(text, at("ship(warm);\n```\n\nThen")), null, "spanning out of the block is not code");
  assert.equal(selectedCodeLanguage(text, at("```rust\nlet warm = true;")), null, "picking the fence itself stays plain");
  assert.equal(selectedCodeLanguage(text, { start: 0, end: 0 }), null);
});

test("an unnamed or unclosed fence is code with no language named", () => {
  const unnamed = "```\nmake build\n```";
  assert.equal(selectedCodeLanguage(unnamed, { start: 4, end: 14 }), "");
  const unclosed = "run:\n\n```sh\nmake build";
  assert.equal(selectedCodeLanguage(unclosed, { start: 12, end: 22 }), "sh");
  const tilde = "~~~go\nrun()\n~~~";
  assert.equal(selectedCodeLanguage(tilde, { start: 6, end: 11 }), "go");
});

test("a selection inside an inline snippet is code with no language named", () => {
  const text = "Run `make build` first, then ``ship `warm` now`` and rest.";
  const at = (part) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length });
  assert.equal(selectedCodeLanguage(text, at("make build")), "");
  assert.equal(selectedCodeLanguage(text, at("build")), "", "part of a snippet still counts");
  assert.equal(selectedCodeLanguage(text, at("ship `warm` now")), "", "a longer run can hold backticks");
  assert.equal(selectedCodeLanguage(text, at("`make build`")), null, "picking the backticks stays plain");
  assert.equal(selectedCodeLanguage(text, at("make build` first")), null, "spanning out stays plain");
  assert.equal(selectedCodeLanguage(text, at("and rest.")), null, "prose is not code");
  const escaped = "Type \\`make build\\` literally.";
  assert.equal(selectedCodeLanguage(escaped, { start: 7, end: 17 }), null, "escaped backticks are prose");
  const fenced = "```\nrun `make build`\n```";
  assert.equal(selectedCodeLanguage(fenced, { start: 9, end: 19 }), "", "a fence still names the code, unnamed here");
});

test("a selection inside an indented block is code, dedented for the note", () => {
  const text = "Try this:\n\n    let warm = true;\n    ship(warm);\n\nThen rest.";
  const at = (part) => ({ start: text.indexOf(part), end: text.indexOf(part) + part.length });
  assert.equal(selectedCodeLanguage(text, at("let warm = true;")), "");
  assert.equal(selectedCodeLanguage(text, at("warm = true")), "", "mid-line edges still count");
  assert.equal(selectedCodeLanguage(text, at("ship(warm);\n\nThen")), null, "spanning out stays plain");
  assert.equal(selectedCodeLanguage(text, at("Then rest.")), null, "prose is not code");
  const excerpt = savedExcerptSelection(text, at("    let warm = true;\n    ship(warm);"));
  assert.deepEqual(excerpt, { text: "let warm = true;\nship(warm);", codeLanguage: "" });
  const paragraph = "Try this:\n    not code, a wrapped line";
  assert.equal(selectedCodeLanguage(paragraph, { start: 14, end: 22 }), null, "indent cannot interrupt a paragraph");
  const listed = "- item\n\n    list content, not code";
  assert.equal(selectedCodeLanguage(listed, { start: 12, end: 24 }), null, "indent under a list item is its content");
  const prose = savedExcerptSelection(text, at("Then rest."));
  assert.deepEqual(prose, { text: "Then rest." });
});

test("different parts of one message are separate chips, the same part is one", () => {
  const key = "thread-parts-test";
  assert.equal(addQuoteToDraft(key, makeQuoteChip("the cache is warm", source(1))), "added");
  assert.equal(addQuoteToDraft(key, makeQuoteChip("this is fast", source(1))), "added");
  assert.equal(addQuoteToDraft(key, makeQuoteChip("the cache is warm", source(1))), "duplicate");
  // A chip saved before part quoting named only the message in its id;
  // quoting its text again still reads as the same quote.
  const legacy = { ...makeQuoteChip("legacy part", source(2)), id: "thread-1:msg-2" };
  assert.equal(addQuoteToDraft(key, legacy), "added");
  assert.equal(addQuoteToDraft(key, makeQuoteChip("legacy part", source(2))), "duplicate");
  assert.equal(quoteChipsFor(key).length, 3);
  takeQuoteChips(key);
});

test("the draft store holds chips across takes, restores, and the cap", () => {
  const key = "thread-store-test";
  assert.equal(addQuoteToDraft(key, makeQuoteChip("one", source(1))), "added");
  assert.equal(addQuoteToDraft(key, makeQuoteChip("one", source(1))), "duplicate");
  setQuoteChipComment(key, quoteChipsFor(key)[0].id, "note");
  const taken = takeQuoteChips(key);
  assert.equal(quoteChipsFor(key).length, 0);
  restoreQuoteChips(key, taken);
  assert.equal(quoteChipsFor(key)[0].comment, "note");
  removeQuoteChip(key, taken[0].id);
  assert.equal(quoteChipsFor(key).length, 0);
  for (let seq = 0; seq < MAX_QUOTE_CHIPS; seq++)
    assert.equal(addQuoteToDraft(key, makeQuoteChip(`q${seq}`, source(100 + seq))), "added");
  assert.equal(addQuoteToDraft(key, makeQuoteChip("overflow", source(999))), "full");
  takeQuoteChips(key);
});

import {
  clearQuoteChips,
  hydrateQuoteChips,
  mergeRestoredQuoteChips,
  parseQuoteChipsStore,
  quoteChipJumpAvailable,
  serializeQuoteChipsStore,
  setQuoteChipsPersister,
} from "../src/state/quoteChipsModel.ts";

test("chips persist per draft with source, truncation, and comment, in order", () => {
  const first = {
    ...makeQuoteChip("the cache is warm", { ...source(7), projectId: "project-1" }),
    comment: "this claim is wrong",
  };
  const capped = makeQuoteChip("x".repeat(MAX_QUOTE_CHARS + 10), source(9));
  const own = { ...makeQuoteChip("use the warm cache", { ...source(3), role: "user" }), comment: "mine" };
  const raw = serializeQuoteChipsStore({ "thread-1": [first, capped], new: [own], empty: [] });
  const read = parseQuoteChipsStore(raw);
  assert.equal(read.status, "ok");
  assert.deepEqual(Object.keys(read.drafts).sort(), ["new", "thread-1"]);
  assert.deepEqual(read.drafts["thread-1"], [first, capped]);
  assert.deepEqual(read.drafts.new, [own]);
  assert.equal(read.drafts["thread-1"][0].sourceProjectId, "project-1");
  assert.equal(read.drafts["thread-1"][1].truncated, true);
});

test("the persisted format is versioned and a newer file is never misread", () => {
  const chip = makeQuoteChip("kept", source(1));
  const newer = JSON.stringify({ version: 2, drafts: { "thread-1": [chip] } });
  assert.deepEqual(parseQuoteChipsStore(newer), { status: "unsupported", drafts: {} });
  assert.equal(parseQuoteChipsStore("{not json").status, "corrupt");
  assert.equal(parseQuoteChipsStore(JSON.stringify({ drafts: {} })).status, "corrupt");
  assert.equal(parseQuoteChipsStore(JSON.stringify({ version: 0, drafts: {} })).status, "corrupt");
  assert.deepEqual(parseQuoteChipsStore(null), { status: "empty", drafts: {} });
  assert.deepEqual(parseQuoteChipsStore(""), { status: "empty", drafts: {} });
});

test("restoring drops broken chips alone, dedupes, re-caps, and keeps the per-draft cap", () => {
  const good = makeQuoteChip("good", source(1));
  const overCap = { ...makeQuoteChip("y".repeat(10), source(2)), text: "y".repeat(MAX_QUOTE_CHARS + 5), truncated: false };
  const many = Array.from({ length: MAX_QUOTE_CHIPS + 3 }, (_, i) => makeQuoteChip(`q${i}`, source(100 + i)));
  const raw = JSON.stringify({
    version: 1,
    drafts: {
      "thread-1": [good, { id: "broken" }, good, overCap, { ...good, id: "bad-role", role: "system" }],
      "thread-2": many,
      "thread-3": "not a list",
    },
  });
  const read = parseQuoteChipsStore(raw);
  assert.equal(read.status, "ok");
  assert.deepEqual(read.drafts["thread-1"].map((chip) => chip.id), [good.id, overCap.id]);
  assert.equal(read.drafts["thread-1"][1].text.length, MAX_QUOTE_CHARS);
  assert.equal(read.drafts["thread-1"][1].truncated, true);
  assert.equal(read.drafts["thread-2"].length, MAX_QUOTE_CHIPS);
  assert.deepEqual(read.drafts["thread-2"].map((chip) => chip.text), many.slice(0, MAX_QUOTE_CHIPS).map((chip) => chip.text));
  assert.equal(read.drafts["thread-3"], undefined);
});

test("sending, removing, and clearing delete the persisted copy at once; comments coalesce", () => {
  const key = "thread-persist-test";
  const writes = [];
  setQuoteChipsPersister((drafts, urgency) => writes.push({ drafts, urgency }));
  try {
    addQuoteToDraft(key, makeQuoteChip("one", source(1)));
    addQuoteToDraft(key, makeQuoteChip("two", source(2)));
    assert.equal(writes.at(-1).urgency, "now");
    assert.equal(writes.at(-1).drafts[key].length, 2);
    setQuoteChipComment(key, quoteChipsFor(key)[0].id, "note");
    assert.equal(writes.at(-1).urgency, "soon");
    assert.equal(writes.at(-1).drafts[key][0].comment, "note");
    removeQuoteChip(key, quoteChipsFor(key)[1].id);
    assert.equal(writes.at(-1).urgency, "now");
    assert.deepEqual(writes.at(-1).drafts[key].map((chip) => chip.text), ["one"]);
    // Taking for a send empties the persisted draft, so a sent message
    // never resurrects its chips on the next launch.
    const taken = takeQuoteChips(key);
    assert.equal(taken.length, 1);
    assert.equal(writes.at(-1).urgency, "now");
    assert.equal(writes.at(-1).drafts[key], undefined);
    // A failed send restores them, persisted again.
    restoreQuoteChips(key, taken);
    assert.equal(writes.at(-1).drafts[key][0].comment, "note");
    clearQuoteChips(key);
    assert.equal(writes.at(-1).urgency, "now");
    assert.equal(writes.at(-1).drafts[key], undefined);
    const count = writes.length;
    clearQuoteChips(key);
    removeQuoteChip(key, "missing");
    assert.equal(writes.length, count);
  } finally {
    setQuoteChipsPersister(null);
    clearQuoteChips(key);
  }
});

test("restore merges around a chip seeded before it landed, without writing back", () => {
  const key = "thread-restore-race-test";
  const restored = [
    { ...makeQuoteChip("saved one", source(1)), comment: "old note" },
    makeQuoteChip("saved two", source(2)),
  ];
  // The composer seeded a new draft first: the same message re-quoted with a
  // fresh comment, plus a chip the saved file never saw.
  const seeded = { ...makeQuoteChip("saved one", source(1)), comment: "fresh note" };
  const extra = makeQuoteChip("seeded extra", source(3));
  assert.deepEqual(
    mergeRestoredQuoteChips(restored, [seeded, extra]).map((chip) => [chip.text, chip.comment]),
    [["saved one", "fresh note"], ["saved two", ""], ["seeded extra", ""]],
  );
  const writes = [];
  setQuoteChipsPersister((drafts, urgency) => writes.push({ drafts, urgency }));
  try {
    addQuoteToDraft(key, seeded);
    writes.length = 0;
    hydrateQuoteChips({ [key]: restored });
    assert.deepEqual(quoteChipsFor(key).map((chip) => chip.comment), ["fresh note", ""]);
    assert.equal(writes.length, 0);
  } finally {
    setQuoteChipsPersister(null);
    clearQuoteChips(key);
  }
});

test("a chip whose source is gone still sends attributed with its comment; only the jump goes", () => {
  const chip = {
    ...makeQuoteChip("the cache is warm", { ...source(7), projectId: "project-1" }),
    comment: "still counts",
  };
  const known = (patch = {}) => ({
    currentThreadId: "new",
    listedThreadIds: new Set(),
    listsReady: true,
    omittedByProject: {},
    ...patch,
  });
  assert.equal(quoteChipJumpAvailable(chip, known({ currentThreadId: "thread-1" })), true);
  assert.equal(quoteChipJumpAvailable(chip, known({ listedThreadIds: new Set(["thread-1"]) })), true);
  // Unknowns keep the jump: lists not loaded yet, or the source's project
  // still has settled threads paged out of the list.
  assert.equal(quoteChipJumpAvailable(chip, known({ listsReady: false })), true);
  assert.equal(quoteChipJumpAvailable(chip, known({ omittedByProject: { "project-1": 4 } })), true);
  assert.equal(quoteChipJumpAvailable(chip, known()), false);
  assert.equal(quoteChipLabel(chip, false), "Assistant reply · source unavailable");
  assert.equal(
    serializeQuoteChips([chip]),
    "Quoting the assistant's earlier reply:\n> the cache is warm\n\nstill counts",
  );
});

test("the cap never cuts a character in half in shared quote text", () => {
  const straddle = serializeQuoteText("x".repeat(MAX_QUOTE_CHARS - 1) + "\u{1F600}tail", "assistant");
  assert.equal(
    straddle,
    "Quoting part of the assistant's earlier reply (selection truncated):\n> " + "x".repeat(MAX_QUOTE_CHARS - 1),
  );
  const exact = serializeQuoteText("x".repeat(MAX_QUOTE_CHARS - 2) + "\u{1F600}tail", "assistant");
  assert.equal(
    exact,
    "Quoting part of the assistant's earlier reply (selection truncated):\n> " +
      "x".repeat(MAX_QUOTE_CHARS - 2) + "\u{1F600}",
  );
  const atCap = serializeQuoteText("x".repeat(MAX_QUOTE_CHARS - 2) + "\u{1F600}", "assistant");
  assert.equal(atCap, "Quoting the assistant's earlier reply:\n> " + "x".repeat(MAX_QUOTE_CHARS - 2) + "\u{1F600}");
  assert.equal(
    serializeQuoteText("warm \u{1F600} cache", "assistant"),
    "Quoting the assistant's earlier reply:\n> warm \u{1F600} cache",
  );
});

test("the cap never cuts a character in half in a mobile chip or file quote", () => {
  const straddle = makeQuoteChip("x".repeat(MAX_QUOTE_CHARS - 1) + "\u{1F600}tail", source(11));
  assert.equal(straddle.text.length, MAX_QUOTE_CHARS - 1);
  assert.equal(straddle.truncated, true);
  const exact = makeQuoteChip("x".repeat(MAX_QUOTE_CHARS - 2) + "\u{1F600}tail", source(12));
  assert.equal(exact.text.length, MAX_QUOTE_CHARS);
  assert.ok(exact.text.endsWith("\u{1F600}"));
  assert.equal(exact.truncated, true);
  const file = capFileQuoteText("x".repeat(MAX_QUOTE_CHARS - 1) + "\u{1F600}tail", 1, 1);
  assert.equal(file.text.length, MAX_QUOTE_CHARS - 1);
  assert.equal(file.truncated, true);
});

test("restoring a stored chip never brings back half a character", () => {
  const overCap = {
    ...makeQuoteChip("y".repeat(10), source(21)),
    text: "y".repeat(MAX_QUOTE_CHARS - 1) + "\u{1F600}tail",
    truncated: false,
  };
  const legacy = {
    ...makeQuoteChip("y".repeat(10), source(22)),
    text: "y".repeat(MAX_QUOTE_CHARS - 1) + "\uD83D",
    truncated: true,
  };
  const read = parseQuoteChipsStore(JSON.stringify({ version: 1, drafts: { "thread-1": [overCap, legacy] } }));
  assert.equal(read.drafts["thread-1"][0].text.length, MAX_QUOTE_CHARS - 1);
  assert.equal(read.drafts["thread-1"][0].truncated, true);
  assert.equal(read.drafts["thread-1"][1].text.length, MAX_QUOTE_CHARS - 1);
  assert.equal(read.drafts["thread-1"][1].truncated, true);
});

test("the cap still splits between whole characters, combining marks included", () => {
  const chip = makeQuoteChip("x".repeat(MAX_QUOTE_CHARS - 1) + "e\u0301tail", source(13));
  assert.equal(chip.text.length, MAX_QUOTE_CHARS);
  assert.ok(chip.text.endsWith("e"));
  assert.equal(chip.truncated, true);
});

test("a selection seeded into a side chat is held there, not in the source thread", () => {
  const sideKey = "side-thread-test";
  const chip = makeQuoteChip("this claim is wrong", source(31));
  assert.equal(addQuoteToDraft(sideKey, chip), "added");
  assert.deepEqual(quoteChipsFor(sideKey).map((held) => held.text), ["this claim is wrong"]);
  assert.equal(quoteChipsFor(sideKey)[0].sourceThreadId, "thread-1");
  assert.equal(quoteChipsFor("thread-1").some((held) => held.id === chip.id), false);
  assert.equal(
    serializeQuoteChips(quoteChipsFor(sideKey)),
    "Quoting the assistant's earlier reply:\n> this claim is wrong",
  );
  takeQuoteChips(sideKey);
});
