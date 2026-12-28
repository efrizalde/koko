import assert from "node:assert/strict";
import test from "node:test";
import {
  LARGE_PASTE_BYTES,
  adjustFoldedPastes,
  draftWithPasteSentinels,
  expandFoldedPastes,
  foldableSeed,
  pastePreview,
  pastedTextName,
  scanLargePaste,
  withPasteInline,
} from "../src/state/largePaste.ts";
import { buildStructuredTextParts } from "../../../packages/koko-client/src/composerTokens.ts";

const big = "x".repeat(LARGE_PASTE_BYTES);
const paste = (id, at, text = big) => ({
  id,
  name: "pasted-text.txt",
  text,
  bytes: new TextEncoder().encode(text).length,
  lines: text.split("\n").length,
  at,
});

test("a paste at the threshold folds, one byte under stays inline", () => {
  const folded = scanLargePaste("", big);
  assert.equal(folded.bytes, LARGE_PASTE_BYTES);
  assert.equal(folded.draft, "");
  assert.equal(folded.at, 0);
  assert.equal(scanLargePaste("", "x".repeat(LARGE_PASTE_BYTES - 1)), null);
  assert.equal(scanLargePaste("hello", "hello world"), null);
  assert.equal(scanLargePaste("hello world", "hello"), null);
  assert.equal(scanLargePaste("same", "same"), null);
});

test("the threshold counts UTF-8 bytes, not characters", () => {
  // 'é' is two UTF-8 bytes: half the characters reach the threshold.
  const folded = scanLargePaste("", "é".repeat(LARGE_PASTE_BYTES / 2));
  assert.equal(folded.bytes, LARGE_PASTE_BYTES);
  assert.equal(scanLargePaste("", "é".repeat(LARGE_PASTE_BYTES / 2 - 1)), null);
});

test("a paste into existing text folds out and the undo restores it in place", () => {
  const folded = scanLargePaste("before  after", `before ${big} after`);
  assert.equal(folded.at, 7);
  assert.equal(folded.draft, "before  after");
  const restored = withPasteInline(folded.draft, paste("a", folded.at));
  assert.equal(restored.text, `before ${big} after`);
  assert.equal(restored.caret, 7 + big.length);
  // Text deleted since clamps the restore instead of losing the paste.
  assert.equal(withPasteInline("short", paste("a", 99)).text, `short${big}`);
});

test("a replacement paste counts the new text only", () => {
  const folded = scanLargePaste("old text here", big);
  assert.equal(folded.text, big);
  assert.equal(folded.draft, "");
  // Replacing a selection inside a draft keeps the surrounding text.
  const inside = scanLargePaste("keep DROP keep", `keep ${big} keep`);
  assert.equal(inside.draft, "keep  keep");
  assert.equal(inside.at, 5);
});

test("small edits inside large existing text do not fold", () => {
  const large = "z".repeat(LARGE_PASTE_BYTES * 2);
  assert.equal(scanLargePaste(large, `${large}x`), null);
  assert.equal(scanLargePaste(large, `${large}${"y".repeat(LARGE_PASTE_BYTES)}`).bytes, LARGE_PASTE_BYTES);
});

test("folded pastes stay anchored while the draft is edited around them", () => {
  const held = [paste("a", 6), paste("b", 12)];
  // Typing before both shifts both; typing between them shifts only the second.
  assert.deepEqual(adjustFoldedPastes(held, "hello world!", ">> hello world!").map((p) => p.at), [9, 15]);
  assert.deepEqual(adjustFoldedPastes(held, "hello world!", "hello brave world!").map((p) => p.at), [6, 18]);
  // Deleting before a paste pulls it back; deleting after it leaves it.
  assert.deepEqual(adjustFoldedPastes(held, "hello world!", "world!").map((p) => p.at), [0, 6]);
  assert.deepEqual(adjustFoldedPastes(held, "hello world!", "hello ").map((p) => p.at), [6, 6]);
  // Replacing the text a paste sits in collapses it to the replacement's start.
  assert.deepEqual(adjustFoldedPastes([paste("a", 8)], "hello world!", "hello there!").map((p) => p.at), [6]);
  // No edit, no move, and the paste text is never touched.
  const same = adjustFoldedPastes(held, "hello", "hello");
  assert.deepEqual(same.map((p) => p.at), [6, 12]);
  assert.equal(same[0].text, big);
});

test("chip names avoid collisions with the rest of the draft", () => {
  assert.equal(pastedTextName([]), "pasted-text.txt");
  assert.equal(pastedTextName(["pasted-text.txt"]), "pasted-text-2.txt");
  assert.equal(pastedTextName(["Pasted-Text.txt", "pasted-text-2.txt"]), "pasted-text-3.txt");
});

test("the preview shows the first lines, clipped", () => {
  assert.equal(pastePreview("one\ntwo\nthree"), "one ⏎ two");
  assert.equal(pastePreview("a".repeat(100)), `${"a".repeat(71)}…`);
  const family = "👨‍👩‍👧‍👦";
  assert.equal(pastePreview(family.repeat(80)), `${family.repeat(71)}…`);
});

test("a folded paste sends as pasted text content at the paste point", () => {
  const held = [paste("a", 6)];
  const built = buildStructuredTextParts(draftWithPasteSentinels("look:  done", held), new Set(), []);
  const parts = expandFoldedPastes(built, held);
  // Prose, then the paste as its own text part, then the rest: boundary
  // spaces survive and nothing becomes a file attachment.
  assert.deepEqual(parts, [
    { type: "text", text: "look: " },
    { type: "text", text: big },
    { type: "text", text: " done" },
  ]);
});

test("a paste-only draft sends the paste alone, and two pastes keep their order", () => {
  const only = [paste("a", 0)];
  assert.deepEqual(
    expandFoldedPastes(buildStructuredTextParts(draftWithPasteSentinels("", only), new Set(), []), only),
    [{ type: "text", text: big }],
  );
  const first = "a".repeat(LARGE_PASTE_BYTES);
  const second = "b".repeat(LARGE_PASTE_BYTES);
  const held = [paste("b", 3, second), paste("a", 0, first)];
  const parts = expandFoldedPastes(
    buildStructuredTextParts(draftWithPasteSentinels("mid", held), new Set(), []),
    held,
  );
  assert.deepEqual(parts.map((part) => part.text), [first, "mid", second]);
});

test("tokens inside a folded paste stay literal, draft tokens still build", () => {
  const log = `@image1 /skill ${"x".repeat(LARGE_PASTE_BYTES)}`;
  const held = [paste("a", 0, log)];
  const parts = expandFoldedPastes(
    buildStructuredTextParts(draftWithPasteSentinels("", held), new Set(), []),
    held,
  );
  assert.deepEqual(parts, [{ type: "text", text: log }]);
  // Non-text parts pass through expansion untouched.
  const attachment = { type: "attachment", asset_id: "1", name: "a.png", media_type: "image/png", size: 1 };
  assert.deepEqual(expandFoldedPastes([attachment], held), [attachment]);
  assert.deepEqual(expandFoldedPastes([{ type: "text", text: "plain" }], []), [
    { type: "text", text: "plain" },
  ]);
});

test("a seeded text at the threshold folds, a small seed stays inline", () => {
  const folded = foldableSeed(big);
  assert.equal(folded.text, big);
  assert.equal(folded.bytes, LARGE_PASTE_BYTES);
  assert.equal(folded.lines, 1);
  assert.equal(foldableSeed("x".repeat(LARGE_PASTE_BYTES - 1)), null);
  assert.equal(foldableSeed("quote this"), null);
  // The threshold counts UTF-8 bytes for seeds too.
  assert.equal(foldableSeed("é".repeat(LARGE_PASTE_BYTES / 2)).bytes, LARGE_PASTE_BYTES);
  assert.equal(foldableSeed("line\n".repeat(820)).lines, 821);
});
