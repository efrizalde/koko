import assert from "node:assert/strict"
import test from "node:test"

import {
  clipGraphemes,
  clipGraphemesWithin,
  exceedsGraphemes,
  firstGrapheme,
  graphemeCountUpTo,
  graphemePrefix,
  graphemePrefixWithinUnits,
} from "../src/text.ts"
import { titleFromMessage } from "../src/newChat.ts"
import { spaceInitials } from "../src/spaces.ts"

// Clusters that must never be split: flag, ZWJ family, ZWJ profession,
// skin tone, keycap, decomposed accent, Indic conjunct, Thai vowel signs,
// and a lone Tibetan stack.
const CLUSTERS = [
  "\u{1F1EF}\u{1F1F5}", // flag: JP
  "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}\u{200D}\u{1F466}", // ZWJ family
  "\u{1F469}\u{200D}\u{1F4BB}", // ZWJ profession
  "\u{1F44D}\u{1F3FD}", // skin tone
  "1\u{FE0F}\u{20E3}", // keycap
  "e\u{0301}", // decomposed accent
  "\u{0915}\u{094D}\u{0937}", // Indic conjunct (kssa)
  "\u{0E01}\u{0E34}", // Thai: ko + sara i (above vowel sign)
  "\u{0F40}\u{0F90}", // Tibetan: ka + subjoined ka
]

test("each cluster counts as one grapheme", () => {
  for (const cluster of CLUSTERS) {
    assert.equal(graphemeCountUpTo(cluster, 10), 1, `cluster ${JSON.stringify(cluster)} must segment as one`)
    assert.equal(firstGrapheme(cluster), cluster)
    assert.equal(graphemePrefix(cluster, 1), cluster)
    assert.equal(exceedsGraphemes(cluster, 1), false)
  }
})

test("a cut never lands inside a cluster", () => {
  for (const cluster of CLUSTERS) {
    const text = `ab${cluster}cd`
    assert.equal(graphemePrefix(text, 2), "ab")
    assert.equal(graphemePrefix(text, 3), `ab${cluster}`)
    assert.equal(clipGraphemes(text, 3), `ab${cluster}…`)
    assert.equal(clipGraphemes(text, 5), text)
    assert.equal(clipGraphemesWithin(text, 4), `ab${cluster}…`)
  }
})

test("clipGraphemesWithin keeps the ellipsis inside the limit", () => {
  assert.equal(clipGraphemesWithin("abcdefghij", 5), "abcd…")
  assert.equal(clipGraphemesWithin("abcde", 5), "abcde")
  assert.equal(clipGraphemes("abcdefghij", 5), "abcde…")
})

test("a unit cap backs off to a cluster boundary", () => {
  assert.equal(graphemePrefixWithinUnits("ab\u{1F600}cd", 3), "ab")
  assert.equal(graphemePrefixWithinUnits("ab\u{1F600}cd", 4), "ab\u{1F600}")
  assert.equal(graphemePrefixWithinUnits("ab\u{1F600}", 4), "ab\u{1F600}")
  assert.equal(graphemePrefixWithinUnits("abc", 0), "")
  for (const cluster of CLUSTERS) {
    const cut = graphemePrefixWithinUnits(`ab${cluster}cd`, 2 + cluster.length - 1)
    assert.equal(cut, "ab", `cluster ${JSON.stringify(cluster)} must not be split by a unit cap`)
  }
})

test("counting stops at the cap", () => {
  assert.equal(graphemeCountUpTo("x".repeat(1000), 5), 5)
  assert.equal(exceedsGraphemes("abc", 2), true)
  assert.equal(exceedsGraphemes("abc", 3), false)
  assert.equal(firstGrapheme(""), "")
})

test("the optimistic title mirror cuts on cluster boundaries", () => {
  const flag = "\u{1F1EF}\u{1F1F5}"
  const line = `${"a".repeat(59)}${flag}tail`
  const title = titleFromMessage({ parts: [{ type: "text", text: line }] })
  assert.equal(title, `${"a".repeat(59)}${flag}…`)
})

test("space initials keep their grapheme behavior", () => {
  assert.equal(spaceInitials("Side Projects"), "SP")
  assert.equal(spaceInitials("e\u{0301}cole"), "E\u{0301}")
  assert.equal(spaceInitials("\u{1F600} Fun"), "F")
  // A small tile shows one initial: the cut keeps the whole cluster, and a
  // two-initial tile keeps the second initial after an accented first one.
  assert.equal(spaceInitials("e\u{0301}cole Projet", 1), "E\u{0301}")
  assert.equal(spaceInitials("e\u{0301}cole Projet"), "E\u{0301}P")
  assert.equal(spaceInitials("\u{10428}bc Def", 1), "\u{10400}")
})
