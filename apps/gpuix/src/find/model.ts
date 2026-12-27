// Find in thread (#297): the pure parts. The daemon (`threads.find`) returns every hit of the query in the thread's whole
// history, in transcript order; these helpers step through them, say which block and which of its matches a hit is, and
// whether the block still has to be paged in through the older-history paging.
import { expandRangesToGraphemes } from '../../../../packages/koko-client/src/searchText.ts'
import { bloodMatch } from '../transcript/blood.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadFindHit, ThreadFindPart } from '../../../../packages/koko-client/src/types.ts'

/** The match the bar points at: a block's part and which of that part's matches it is. */
export interface FindTarget {
  seq: number
  part: ThreadFindPart
  itemId: string
  /** The nth match of the query in that part's text. */
  occurrence: number
  /** Bumped on every jump, so a jump to the same match again still scrolls to it. */
  generation: number
}

/** The next (or previous) hit, wrapping around. `index` -1 is before the first. */
export function stepIndex(index: number, count: number, backwards: boolean): number {
  if (count <= 0) return -1
  if (index < 0) return backwards ? count - 1 : 0
  return (index + (backwards ? count - 1 : 1)) % count
}

/** The first hit at or after the reading position (a row `seq`), so the first jump goes forward from where the reader is. */
export function firstIndexFrom(hits: readonly ThreadFindHit[], seq: number | null): number {
  if (!hits.length) return -1
  if (seq == null) return hits.length - 1
  const at = hits.findIndex((hit) => hit.seq >= seq)
  return at < 0 ? hits.length - 1 : at
}

const samePart = (a: ThreadFindHit, b: ThreadFindHit) => a.seq === b.seq && a.part === b.part && a.item_id === b.item_id

/** What hit `index` points at. Hits of one part arrive in offset order, so its matches before it give its occurrence. */
export function targetOf(hits: readonly ThreadFindHit[], index: number, generation: number): FindTarget | null {
  const hit = hits[index]
  if (!hit) return null
  let occurrence = 0
  for (let i = index - 1; i >= 0 && samePart(hits[i]!, hit); i--) occurrence++
  return { seq: hit.seq, part: hit.part, itemId: hit.item_id, occurrence, generation }
}

/** Whether the target's block is not loaded yet but an older page can still bring it. */
export function needsOlderPage(blocks: readonly Block[], target: { seq: number }, hasEarlier: boolean): boolean {
  if (!hasEarlier) return false
  if (blocks.some((block) => block.seq === target.seq)) return false
  const oldest = blocks.find((block) => block.seq > 0)?.seq
  // Everything from the oldest loaded row on is here; a missing row past it is one the transcript does not show.
  return oldest === undefined || oldest > target.seq
}

// The daemon's matcher, mirrored for the text on screen: query and text are decomposed (NFD, after
// per-character lowercasing when case-insensitive), so composed and decomposed spellings match each
// other, and a match must start and end where a character ends (a starter plus its combining marks; a
// Hangul syllable's jamo are one character), so an accented letter never matches the first part of a
// letter carrying a further mark. Ranges are UTF-16 offsets into the original text and cover the whole
// original character(s).
interface Decomposed { ch: string; start: number; end: number; mark: boolean }

const markCache = new Map<string, boolean>()
/** Whether `ch` (already decomposed) is a combining mark: canonical ordering moves it before a mark of
 *  the highest combining class, unless it is that mark itself. */
function isMark(ch: string): boolean {
  let mark = markCache.get(ch)
  if (mark === undefined) {
    mark = ch === '\u0345' || ('\u0345' + ch).normalize('NFD') !== '\u0345' + ch
    markCache.set(ch, mark)
  }
  return mark
}

/** Combining-class order of two marks, read off canonical ordering itself. */
function compareMarks(a: string, b: string): number {
  if (a === b) return 0
  if ((a + b).normalize('NFD').startsWith(b)) return 1
  if ((b + a).normalize('NFD').startsWith(a)) return -1
  return 0
}

function decompose(text: string, caseSensitive: boolean): Decomposed[] {
  const out: Decomposed[] = []
  for (let at = 0; at < text.length;) {
    const ch = String.fromCodePoint(text.codePointAt(at)!)
    const folded = caseSensitive ? ch : ch.toLowerCase()
    for (const part of folded.normalize('NFD')) out.push({ ch: part, start: at, end: at + ch.length, mark: isMark(part) })
    at += ch.length
  }
  // Canonical ordering: each run of combining marks sorts stably by combining class.
  for (let run = 0; run < out.length;) {
    if (!out[run]!.mark) { run++; continue }
    let end = run + 1
    while (end < out.length && out[end]!.mark) end++
    const sorted = out.slice(run, end).sort((a, b) => compareMarks(a.ch, b.ch))
    out.splice(run, end - run, ...sorted)
    run = end
  }
  return out
}

const isLead = (ch: string) => { const c = ch.codePointAt(0)!; return (c >= 0x1100 && c <= 0x115f) || (c >= 0xa960 && c <= 0xa97c) }
const isVowel = (ch: string) => { const c = ch.codePointAt(0)!; return (c >= 0x1160 && c <= 0x11a7) || (c >= 0xd7b0 && c <= 0xd7c6) }
const isTail = (ch: string) => { const c = ch.codePointAt(0)!; return (c >= 0x11a8 && c <= 0x11ff) || (c >= 0xd7cb && c <= 0xd7fb) }

/**
 * Non-overlapping match ranges of `query` in `text`, in order, as UTF-16
 * offsets. Which matches exist follows the daemon's character-edge rule
 * above; each range is then widened to whole grapheme clusters, so the
 * highlight never splits an Indic syllable or a modified emoji.
 */

export function findRanges(text: string, query: string, caseSensitive: boolean): [number, number][] {
  if (!query || query.includes('\n') || query.includes('\r')) return []
  // ASCII case folding preserves offsets. Neither side needs decomposition or a character map.
  if (!/[^\x00-\x7f]/.test(query) && !/[^\x00-\x7f]/.test(text)) {
    const haystack = caseSensitive ? text : text.toLowerCase()
    const needle = caseSensitive ? query : query.toLowerCase()
    const ranges: [number, number][] = []
    for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) {
      ranges.push([i, i + needle.length])
    }
    return ranges
  }
  const needle = decompose(query, caseSensitive).map((part) => part.ch).join('')
  const parts = decompose(text, caseSensitive)
  const haystack = parts.map((part) => part.ch).join('')
  const indexAt = new Map<number, number>()
  let at = 0
  parts.forEach((part, index) => { indexAt.set(at, index); at += part.ch.length })
  const edgeBefore = (index: number): boolean => {
    const part = parts[index]!
    if (part.mark) return false
    if (isVowel(part.ch) && index > 0 && isLead(parts[index - 1]!.ch)) return false
    return !(isTail(part.ch) && index > 1 && isVowel(parts[index - 1]!.ch) && isLead(parts[index - 2]!.ch))
  }
  const ranges: [number, number][] = []
  for (let from = 0;;) {
    const start = haystack.indexOf(needle, from)
    if (start < 0) {
      return expandRangesToGraphemes(text, ranges.map(([rangeStart, rangeEnd]) => ({ start: rangeStart, end: rangeEnd })))
        .map((range) => [range.start, range.end] as [number, number])
    }
    const end = start + needle.length
    const first = indexAt.get(start)
    const past = end === haystack.length ? parts.length : indexAt.get(end)
    if (first !== undefined && past !== undefined && first < past
      && (first === 0 || edgeBefore(first)) && (past === parts.length || edgeBefore(past))) {
      const covered = parts.slice(first, past)
      ranges.push([Math.min(...covered.map((part) => part.start)), Math.max(...covered.map((part) => part.end))])
      from = end
    } else {
      // A refused candidate may overlap a real match, so step one character, not past it.
      from = start + String.fromCodePoint(haystack.codePointAt(start)!).length
    }
  }
}

/** Where the nth match of `query` in `text` starts (the last one when the daemon counted more than the text shows), or -1. */
export function nthMatch(text: string, query: string, caseSensitive: boolean, occurrence: number): number {
  if (!query || query.includes('\n') || query.includes('\r')) return -1
  if (!caseSensitive && text.length >= 8192) {
    const at = bloodMatch(text, query, occurrence)
    if (at !== undefined) return at
  }
  if (!/[^\x00-\x7f]/.test(query) && !/[^\x00-\x7f]/.test(text)) {
    const haystack = caseSensitive ? text : text.toLowerCase()
    const needle = caseSensitive ? query : query.toLowerCase()
    let last = -1
    for (let i = haystack.indexOf(needle); i >= 0; i = haystack.indexOf(needle, i + needle.length)) {
      last = i
      if (occurrence-- === 0) break
    }
    return last
  }
  // A query cannot span a newline. Bound the Unicode character map to
  // complete lines and stop once the requested occurrence is known. Keep
  // the LF at the start of the next slice: a leading combining mark there
  // is not the first character of the document.
  // A non-ASCII needle after folding cannot occur in ASCII-only lines.
  // Some non-ASCII queries (e.g. the Kelvin sign) do fold to ASCII.
  const requiresUnicode = /[^\x00-\x7f]/.test(query) && decompose(query, caseSensitive).some(part => part.ch.charCodeAt(0) > 127)
  let last = -1
  for (let start = 0; start < text.length;) {
    const newline = text.indexOf('\n', start + Math.max(1024, query.length))
    const end = newline < 0 ? text.length : newline
    const slice = text.slice(start, end)
    const ranges = requiresUnicode && !/[^\x00-\x7f]/.test(slice) ? [] : findRanges(slice, query, caseSensitive)
    if (occurrence < ranges.length) return start + ranges[occurrence]![0]
    if (ranges.length) last = start + ranges[ranges.length - 1]![0]
    occurrence -= ranges.length
    start = end
  }
  return last
}

// The jump and every mounted piece of the answer ask for this same offset.
// Keep one result per live target. A streaming edit must invalidate it.
const answerMatches = new WeakMap<FindTarget, { text: string; query: string; occurrence: number; at: number }>()
export function answerMatch(target: FindTarget, text: string, query: string): number {
  const hit = answerMatches.get(target)
  if (hit && hit.occurrence === target.occurrence && hit.text === text && hit.query === query) return hit.at
  const at = nthMatch(text, query, false, target.occurrence)
  answerMatches.set(target, { text, query, occurrence: target.occurrence, at })
  return at
}

/** How many matches of `query` start before `offset` in `text` (the active index inside a piece that starts at 0). */
export function matchesBefore(text: string, query: string, caseSensitive: boolean, offset: number): number {
  if (!query) return 0
  return findRanges(text, query, caseSensitive).filter(([start]) => start < offset).length
}

/** The identity a cross-thread search hit carries for its matched message (#734). */
export interface SearchJumpTarget {
  /** The search text that matched, for highlighting. */
  query: string
  /** Event sequence of the matched message. */
  matchedSeq: number
  /** Message id of the matched message (a find hit's `item_id`). */
  matchedItemId: string
}

/**
 * Which of one find page's hits is the first match inside the search hit's
 * message, or -1 when this page holds none. Only the message part counts:
 * reasoning or tool text in the same turn is not the message the snippet
 * promised.
 */
export function resolveSearchHit(hits: readonly ThreadFindHit[], target: Pick<SearchJumpTarget, 'matchedItemId'>): number {
  return hits.findIndex((hit) => hit.part === 'message' && hit.item_id === target.matchedItemId)
}

/**
 * Where the matched message sits relative to one find page (hits are in
 * transcript order): a later page, an earlier page, or this page's span.
 * The message's block sequence can precede its completion event, so a page
 * whose span covers `matchedSeq` without holding the message means the
 * message is gone or no longer matches, not that another page holds it.
 */
export function searchHitPageDirection(hits: readonly ThreadFindHit[], matchedSeq: number): 'earlier' | 'later' | 'here' {
  if (!hits.length) return 'here'
  if (hits[hits.length - 1]!.seq < matchedSeq) return 'later'
  if (hits[0]!.seq > matchedSeq) return 'earlier'
  return 'here'
}

/** A search hit's jump target, or null when the hit is a title/browse hit (or an older daemon sent no identity). */
export function searchJumpTarget(
  hit: { matched_seq?: number | null; matched_item_id?: string | null },
  query: string,
): SearchJumpTarget | null {
  const trimmed = query.trim()
  if (!trimmed || hit.matched_seq == null || !hit.matched_item_id) return null
  return { query: trimmed, matchedSeq: hit.matched_seq, matchedItemId: hit.matched_item_id }
}
