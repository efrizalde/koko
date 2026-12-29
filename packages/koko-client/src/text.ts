// Grapheme-safe text truncation for user-visible limits (titles, previews,
// labels). A cut never lands inside a grapheme cluster: flags, ZWJ emoji,
// keycaps, and combining sequences stay whole. Byte budgets are a different
// concern and stay byte-based elsewhere.
//
// Segmentation uses Intl.Segmenter (UAX #29 extended grapheme clusters)
// where the platform provides it. The fallback iterates code points, which
// keeps surrogate pairs whole but can still split joined sequences on
// runtimes without a segmenter. Every helper segments lazily and stops at
// the limit plus one cluster, so hot paths never segment unbounded text.

const segmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

/** The grapheme clusters of `text`, stopping after `limit` clusters when given. */
function* graphemes(text: string, limit = Number.POSITIVE_INFINITY): Generator<string> {
  let taken = 0;
  if (segmenter) {
    for (const part of segmenter.segment(text)) {
      if (taken >= limit) return;
      taken += 1;
      yield part.segment;
    }
    return;
  }
  for (const point of text) {
    if (taken >= limit) return;
    taken += 1;
    yield point;
  }
}

/** The first grapheme cluster of `text` ("" when empty). */
export function firstGrapheme(text: string): string {
  for (const cluster of graphemes(text, 1)) return cluster;
  return "";
}

/** Every grapheme cluster of `text`, in order. For short labels and paths cut from both ends. */
export function graphemeClusters(text: string): string[] {
  return [...graphemes(text)];
}

/** The first `limit` grapheme clusters of `text`, or all of it when shorter. */
export function graphemePrefix(text: string, limit: number): string {
  let out = "";
  for (const cluster of graphemes(text, limit)) out += cluster;
  return out;
}

/** Whether `text` holds more than `limit` grapheme clusters. */
export function exceedsGraphemes(text: string, limit: number): boolean {
  let taken = 0;
  for (const _cluster of graphemes(text, limit + 1)) {
    taken += 1;
    if (taken > limit) return true;
  }
  return false;
}

/** The grapheme count of `text`, stopping early at `cap`. */
export function graphemeCountUpTo(text: string, cap: number): number {
  let taken = 0;
  for (const _cluster of graphemes(text, cap)) taken += 1;
  return taken;
}

/**
 * `text` cut to at most `limit` grapheme clusters, with "…" appended when
 * anything was cut. The ellipsis sits outside the limit, matching the
 * existing preview style.
 */
export function clipGraphemes(text: string, limit: number): string {
  return exceedsGraphemes(text, limit) ? `${graphemePrefix(text, limit)}…` : text;
}

/**
 * `text` cut to at most `limit` UTF-16 units without splitting a grapheme
 * cluster. For storage caps stated in units, where a plain slice could
 * leave a lone surrogate or half a joined emoji behind.
 */
export function graphemePrefixWithinUnits(text: string, limit: number): string {
  if (text.length <= limit) return text;
  let out = "";
  for (const cluster of graphemes(text)) {
    if (out.length + cluster.length > limit) break;
    out += cluster;
  }
  return out;
}

/**
 * `text` cut to at most `limit` grapheme clusters including the ellipsis:
 * keeps `limit - 1` clusters plus "…" when cut. For labels whose total
 * visible length is the limit.
 */
export function clipGraphemesWithin(text: string, limit: number): string {
  return exceedsGraphemes(text, limit) ? `${graphemePrefix(text, Math.max(0, limit - 1)).trimEnd()}…` : text;
}
