// Find in thread (#297): the pure parts. The daemon (`threads.find`) returns every hit of the query in the thread's whole
// history, in transcript order; these helpers step through them, say which block and which of its matches a hit is, and
// whether the block still has to be paged in through the older-history paging.
import { findRanges } from '@gpuix/react'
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

/** Where the nth match of `query` in `text` starts (the last one when the daemon counted more than the text shows), or -1. */
export function nthMatch(text: string, query: string, caseSensitive: boolean, occurrence: number): number {
  if (!query) return -1
  const ranges = findRanges({ text, query, caseSensitive })
  if (!ranges.length) return -1
  return ranges[Math.min(occurrence, ranges.length - 1)]![0]
}

/** How many matches of `query` start before `offset` in `text` (the active index inside a piece that starts at 0). */
export function matchesBefore(text: string, query: string, caseSensitive: boolean, offset: number): number {
  if (!query) return 0
  return findRanges({ text, query, caseSensitive }).filter(([start]) => start < offset).length
}
