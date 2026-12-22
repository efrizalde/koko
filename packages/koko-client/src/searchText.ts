// Accent-insensitive search matching with highlight ranges on the original
// text. Matching folds both sides: Unicode normalization plus diacritic
// stripping for Latin, Greek, and Cyrillic letters (with the usual letter
// expansions), while Indic, Thai, and other scripts keep their vowel signs
// and marks, so only normalization differences fold away there. Display text
// is never altered; a match reports the original grapheme ranges it covers
// and whether it also matches with accents kept (exact), so callers can rank
// exact matches first and highlight whole graphemes.

export interface SearchMatchRange {
  /** UTF-16 offset in the original text, inclusive. */
  start: number;
  /** UTF-16 offset in the original text, exclusive. */
  end: number;
}

export interface SearchTextMatch {
  /** The query also matches with accents kept (normalization-insensitive). */
  exact: boolean;
  /** Highlight ranges in the original text, merged and in order. */
  ranges: SearchMatchRange[];
}

export interface PreparedSearchText {
  text: string;
  folded: string;
  /** Per folded UTF-16 offset: the original grapheme start covering it. */
  starts: number[];
  /** Per folded UTF-16 offset: the original grapheme end covering it. */
  ends: number[];
}

export interface PreparedSearchQuery {
  raw: string;
  folded: string;
  /** NFC + lowercase: accent-sensitive, normalization-insensitive. */
  exact: string;
}

const EXPANSIONS: Record<string, string> = {
  ß: "ss",
  æ: "ae",
  œ: "oe",
  ø: "o",
  đ: "d",
  ð: "d",
  þ: "th",
  ł: "l",
  ħ: "h",
  ŋ: "n",
  ı: "i",
};

const MARK = /\p{M}/u;
const STRIPPED_MARK = /[\p{Mn}\p{Me}]/u;
const VIRAMAS = new Set([
  0x094d, 0x09cd, 0x0a4d, 0x0acd, 0x0b4d, 0x0bcd, 0x0c4d, 0x0ccd, 0x0d4d, 0x0dca,
  0x17d1, 0x17d3, 0x1b45, 0xa98b, 0xeb48,
]);

function isStrippedScript(codePoint: number): boolean {
  return (
    (codePoint >= 0x0041 && codePoint <= 0x024f) || // Latin, Latin Extended-A/B
    codePoint === 0x00aa ||
    codePoint === 0x00ba ||
    (codePoint >= 0x0370 && codePoint <= 0x03ff) || // Greek
    (codePoint >= 0x0400 && codePoint <= 0x04ff) || // Cyrillic
    (codePoint >= 0x1e00 && codePoint <= 0x1fff) || // Latin Extended Additional, Greek Extended
    (codePoint >= 0x2c60 && codePoint <= 0x2c7f) ||
    (codePoint >= 0xa720 && codePoint <= 0xa7ff) ||
    (codePoint >= 0xab30 && codePoint <= 0xab6f) ||
    (codePoint >= 0xff21 && codePoint <= 0xff3a) ||
    (codePoint >= 0xff41 && codePoint <= 0xff5a)
  );
}

function foldGrapheme(grapheme: string): string {
  const first = grapheme.codePointAt(0) ?? 0;
  const lower = grapheme.toLowerCase();
  if (!isStrippedScript(first)) return lower.normalize("NFD");
  let folded = "";
  for (const char of lower.normalize("NFKD")) {
    if (STRIPPED_MARK.test(char)) continue;
    folded += EXPANSIONS[char] ?? char;
  }
  return folded;
}

const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
  : null;

/** Grapheme ranges of `text` as UTF-16 [start, end) pairs. */
export function graphemeRanges(text: string): SearchMatchRange[] {
  if (segmenter) {
    const ranges: SearchMatchRange[] = [];
    for (const part of segmenter.segment(text)) {
      ranges.push({ start: part.index, end: part.index + part.segment.length });
    }
    return ranges;
  }
  return fallbackGraphemeRanges(text);
}

/** Approximation used where Intl.Segmenter is unavailable: never split a base from its marks. */
export function fallbackGraphemeRanges(text: string): SearchMatchRange[] {
  const ranges: SearchMatchRange[] = [];
  let start = 0;
  let offset = 0;
  let previous = -1;
  let regional = 0;
  for (const char of text) {
    const codePoint = char.codePointAt(0) ?? 0;
    const joins =
      offset > 0 &&
      (MARK.test(char) ||
        codePoint === 0x200d ||
        previous === 0x200d ||
        (codePoint >= 0xfe00 && codePoint <= 0xfe0f) ||
        (codePoint >= 0xe0100 && codePoint <= 0xe01ef) ||
        (codePoint >= 0x1f3fb && codePoint <= 0x1f3ff) ||
        (codePoint >= 0x0e30 && codePoint <= 0x0e3a) ||
        (codePoint >= 0x0e47 && codePoint <= 0x0e4e) ||
        VIRAMAS.has(previous) ||
        (codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff && regional % 2 === 1));
    if (!joins && offset > 0) {
      ranges.push({ start, end: offset });
      start = offset;
      regional = 0;
    }
    regional = codePoint >= 0x1f1e6 && codePoint <= 0x1f1ff ? regional + 1 : 0;
    previous = codePoint;
    offset += char.length;
  }
  if (text.length) ranges.push({ start, end: text.length });
  return ranges;
}

/**
 * Widen each range to whole grapheme clusters, so a highlight never splits
 * an Indic syllable from its vowel sign, an emoji from its skin-tone
 * modifier, a flag, or a zero-width-joiner sequence. Which matches exist is
 * the caller's decision and does not change here: ranges keep their count
 * and order, only their edges move outward. Boundaries are segmented once
 * for the whole call, so widening many ranges stays linear in the text.
 */
export function expandRangesToGraphemes(
  text: string,
  ranges: readonly SearchMatchRange[],
): SearchMatchRange[] {
  if (!ranges.length || !/[^\x00-\x7f]/.test(text)) {
    return ranges.map((range) => ({ start: range.start, end: range.end }));
  }
  const boundaries = graphemeRanges(text).flatMap((range) => [range.start, range.end]);
  const floor = (at: number): number => {
    let lo = 0;
    let hi = boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (boundaries[mid]! <= at) lo = mid + 1;
      else hi = mid;
    }
    return boundaries[Math.max(0, lo - 1)] ?? 0;
  };
  const ceil = (at: number): number => {
    let lo = 0;
    let hi = boundaries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (boundaries[mid]! < at) lo = mid + 1;
      else hi = mid;
    }
    return boundaries[lo] ?? text.length;
  };
  return ranges.map((range) => ({
    start: floor(Math.max(0, Math.min(range.start, text.length))),
    end: ceil(Math.max(0, Math.min(range.end, text.length))),
  }));
}

/** Fold `text` for matching, keeping the map back to original graphemes. Fold once per candidate per query. */
export function prepareSearchText(text: string): PreparedSearchText {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  for (const range of graphemeRanges(text)) {
    const piece = foldGrapheme(text.slice(range.start, range.end));
    for (let i = 0; i < piece.length; i++) {
      starts.push(range.start);
      ends.push(range.end);
    }
    folded += piece;
  }
  return { text, folded, starts, ends };
}

/** Model filtering needs no highlight offsets. ASCII folds to lowercase without segmentation. */
export function foldSearchText(text: string): string {
  return /[^\x00-\x7f]/.test(text) ? prepareSearchText(text).folded : text.toLowerCase();
}

export function prepareSearchQuery(query: string): PreparedSearchQuery {
  const raw = query.trim();
  return {
    raw,
    folded: foldSearchText(raw),
    exact: raw.normalize("NFC").toLowerCase(),
  };
}

/** Match a prepared candidate against a prepared query. Null when it does not match. */
export function matchSearchText(prepared: PreparedSearchText, query: PreparedSearchQuery): SearchTextMatch | null {
  if (!query.folded) return null;
  const ranges: SearchMatchRange[] = [];
  let from = 0;
  for (;;) {
    const at = prepared.folded.indexOf(query.folded, from);
    if (at < 0) break;
    const start = prepared.starts[at]!;
    const end = prepared.ends[at + query.folded.length - 1]!;
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else ranges.push({ start, end });
    from = at + 1;
  }
  if (!ranges.length) return null;
  const exact = prepared.text.normalize("NFC").toLowerCase().includes(query.exact);
  return { exact, ranges };
}

/** One-off match of `text` against `query`; prefer the prepared forms in loops. */
export function searchTextMatch(text: string, query: string): SearchTextMatch | null {
  return matchSearchText(prepareSearchText(text), prepareSearchQuery(query));
}

export interface RankedSearchMatch<T> {
  item: T;
  match: SearchTextMatch;
}

/**
 * Filter `items` to matches and rank exact-accent matches above folded-only
 * ones, stably within each group. Plain ASCII queries match exactly wherever
 * they matched before, so their order is unchanged.
 */
export function rankSearchMatches<T>(
  items: readonly T[],
  getText: (item: T) => string,
  query: PreparedSearchQuery,
): RankedSearchMatch<T>[] {
  const exact: RankedSearchMatch<T>[] = [];
  const foldedOnly: RankedSearchMatch<T>[] = [];
  for (const item of items) {
    const match = matchSearchText(prepareSearchText(getText(item)), query);
    if (!match) continue;
    (match.exact ? exact : foldedOnly).push({ item, match });
  }
  return [...exact, ...foldedOnly];
}

/**
 * Split `text` into plain and matched segments for highlighting. Ranges are
 * widened to whole grapheme clusters first (and merged where widening makes
 * them touch), so no caller can render half a cluster as its own run.
 */
export function searchSegments(
  text: string,
  ranges: readonly SearchMatchRange[],
): { text: string; matched: boolean }[] {
  const widened: SearchMatchRange[] = [];
  for (const range of expandRangesToGraphemes(text, ranges)) {
    const last = widened[widened.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end);
    else widened.push(range);
  }
  const segments: { text: string; matched: boolean }[] = [];
  let at = 0;
  for (const range of widened) {
    if (range.start > at) segments.push({ text: text.slice(at, range.start), matched: false });
    segments.push({ text: text.slice(range.start, range.end), matched: true });
    at = range.end;
  }
  if (at < text.length) segments.push({ text: text.slice(at), matched: false });
  return segments.filter((segment) => segment.text.length > 0);
}
