import assert from "node:assert/strict";
import test from "node:test";
import {
  expandRangesToGraphemes,
  fallbackGraphemeRanges,
  matchSearchText,
  prepareSearchQuery,
  prepareSearchText,
  rankSearchMatches,
  searchSegments,
  searchTextMatch,
} from "../src/searchText.ts";

const rangesOf = (text, query) => searchTextMatch(text, query)?.ranges;
const highlighted = (text, query) =>
  searchSegments(text, rangesOf(text, query) ?? [])
    .filter((segment) => segment.matched)
    .map((segment) => segment.text);

test("plain queries match accented text and accented queries match plain text", () => {
  assert.deepEqual(rangesOf("Café notes", "cafe"), [{ start: 0, end: 4 }]);
  assert.deepEqual(rangesOf("Cafe notes", "café"), [{ start: 0, end: 4 }]);
  assert.deepEqual(highlighted("Café notes", "cafe"), ["Café"]);
  assert.equal(searchTextMatch("Café notes", "cafe").exact, false);
  assert.equal(searchTextMatch("Café notes", "café").exact, true);
});

test("composed and decomposed forms match each other exactly", () => {
  const composed = "Café"; // é as one code point
  const decomposed = "Café"; // e + combining acute
  assert.equal(searchTextMatch(composed, decomposed).exact, true);
  assert.equal(searchTextMatch(decomposed, composed).exact, true);
  assert.deepEqual(rangesOf(decomposed, "cafe"), [{ start: 0, end: 5 }]);
  assert.deepEqual(highlighted(decomposed, "cafe"), [decomposed]);
});

test("highlighting never splits a base letter from its combining marks", () => {
  const text = "naïve résumé";
  assert.deepEqual(highlighted(text, "naive"), ["naïve"]);
  assert.deepEqual(highlighted(text, "resume"), ["résumé"]);
  // A match ending inside a grapheme's expansion still covers the grapheme.
  assert.deepEqual(highlighted("Straße", "s"), ["S", "ß"]);
});

test("letter expansions match both ways", () => {
  assert.deepEqual(highlighted("Straße fest", "strasse"), ["Straße"]);
  assert.deepEqual(highlighted("Strasse fest", "straße"), ["Strasse"]);
  assert.deepEqual(highlighted("Æsop fables", "aesop"), ["Æsop"]);
  assert.deepEqual(highlighted("Œuvre", "oeuvre"), ["Œuvre"]);
  assert.equal(searchTextMatch("Straße", "straße").exact, true);
  assert.equal(searchTextMatch("Straße", "strasse").exact, false);
});

test("Indic vowel signs are preserved and highlight as one grapheme", () => {
  const hindi = "किताब"; // किताब
  const match = searchTextMatch(hindi, "किता");
  assert.ok(match);
  assert.deepEqual(highlighted(hindi, "किता"), ["किता"]);
  // The vowel sign ि is part of the first grapheme; the highlight keeps it.
  assert.equal(hindi.slice(match.ranges[0].start, match.ranges[0].end), "किता");
  // A query missing the vowel sign does not match: marks are not stripped.
  assert.equal(searchTextMatch(hindi, "कताब"), null);
});

test("Thai vowel signs and tone marks are preserved", () => {
  const thai = "ก๋วยเตี๋ยว"; // ก๋วยเตี๋ยว
  assert.ok(searchTextMatch(thai, "ก๋วย"));
  assert.deepEqual(highlighted(thai, "เตี๋ยว"), ["เตี๋ยว"]);
  assert.equal(searchTextMatch(thai, "กวย"), null);
});

test("exact-accent matches rank above folded-only matches, stably", () => {
  const items = ["Cafe plain", "Café accented", "Another cafe", "Café second"];
  const ranked = rankSearchMatches(items, (item) => item, prepareSearchQuery("café"));
  assert.deepEqual(
    ranked.map((entry) => entry.item),
    ["Café accented", "Café second", "Cafe plain", "Another cafe"],
  );
});

test("plain ASCII ranking is unchanged", () => {
  const items = ["beta report", "alpha report", "report gamma", "unrelated"];
  const ranked = rankSearchMatches(items, (item) => item, prepareSearchQuery("report"));
  assert.deepEqual(
    ranked.map((entry) => entry.item),
    ["beta report", "alpha report", "report gamma"],
  );
  assert.ok(ranked.every((entry) => entry.match.exact));
});

test("every occurrence highlights, merged at grapheme level", () => {
  assert.deepEqual(highlighted("banana", "ana"), ["anana"]);
  assert.deepEqual(highlighted("Café CAFÉ", "cafe"), ["Café", "CAFÉ"]);
});

test("Greek and Cyrillic diacritics fold for matching", () => {
  assert.ok(searchTextMatch("Αθήνα", "αθηνα"));
  assert.ok(searchTextMatch("йога", "иога"));
});

test("empty and non-matching queries do not match", () => {
  assert.equal(searchTextMatch("Café", ""), null);
  assert.equal(searchTextMatch("Café", "tea"), null);
  assert.equal(matchSearchText(prepareSearchText("Café"), prepareSearchQuery("  ")), null);
});

test("the fallback clusterer keeps marks with their base", () => {
  const decomposed = "Café किताब";
  const ranges = fallbackGraphemeRanges(decomposed);
  const graphemes = ranges.map((range) => decomposed.slice(range.start, range.end));
  assert.deepEqual(graphemes.slice(0, 4), ["C", "a", "f", "é"]);
  assert.ok(graphemes.includes("कि"));
});

test("a highlight never splits an Indic syllable or a modified emoji", () => {
  // क़ि is one cluster (base + nukta + vowel sign); matching क़ highlights it whole.
  assert.deepEqual(highlighted("क़िताब", "क़"), ["क़ि"]);
  assert.deepEqual(rangesOf("क़िताब", "क़"), [{ start: 0, end: 3 }]);
  // A base emoji query highlights its skin-tone modifier with it.
  assert.deepEqual(highlighted("ship it 👍🏽 ok", "👍"), ["👍🏽"]);
  // Flags and zero-width-joiner sequences highlight whole, never half.
  assert.deepEqual(highlighted("🇮🇳 flag", "🇮"), ["🇮🇳"]);
  assert.deepEqual(highlighted("👨‍👩‍👧‍👦 family", "👨"), ["👨‍👩‍👧‍👦"]);
});

test("segments widen unaligned ranges to whole clusters and reassemble the text", () => {
  const text = "a 👍🏽 क़िताब";
  // Ranges as a plain substring search would report them: inside both clusters.
  const segments = searchSegments(text, [
    { start: 2, end: 4 },
    { start: 7, end: 9 },
  ]);
  assert.deepEqual(
    segments.filter((segment) => segment.matched).map((segment) => segment.text),
    ["👍🏽", "क़ि"],
  );
  assert.equal(segments.map((segment) => segment.text).join(""), text);
  // Widening keeps the count and order of ranges; only the edges move.
  assert.deepEqual(expandRangesToGraphemes(text, [{ start: 4, end: 6 }]), [{ start: 2, end: 6 }]);
  assert.deepEqual(expandRangesToGraphemes("plain ascii", [{ start: 1, end: 3 }]), [{ start: 1, end: 3 }]);
});

test("segments reassemble the original text", () => {
  const text = "Résumé for Straße";
  const segments = searchSegments(text, rangesOf(text, "strasse"));
  assert.equal(segments.map((segment) => segment.text).join(""), text);
});
