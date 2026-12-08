// Find in thread (#297): reaching the active match. A target in history the client has not loaded is paged in through the
// ordinary older-history paging (`loadEarlier`, one page at a time, the same pages a reader scrolling up gets), so settled
// rows keep their identity and the reading position logic stays the transcript's own. Then the target's row is revealed
// through the virtual rows and the block that draws the match is placed a third of the way down the viewport, unless it is
// already in view.
import type { Block, TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import { needsOlderPage, nthMatch, type FindTarget } from './model.ts'

/** Older pages loaded at most for one jump (each is several whole turns). */
export const MAX_FIND_PAGES = 400

/** Page older history in until the target's block is loaded, no older page is left, or the jump is superseded. */
export async function pageInTarget(target: { seq: number }, io: {
  blocks: () => readonly Block[]
  hasEarlier: () => boolean
  /** One older page; resolves once it is in the transcript. */
  loadEarlier: () => Promise<unknown>
  cancelled: () => boolean
}): Promise<number> {
  let pages = 0
  while (pages < MAX_FIND_PAGES && !io.cancelled() && needsOlderPage(io.blocks(), target, io.hasEarlier())) {
    const before = io.blocks().length
    await io.loadEarlier()
    pages++
    // A page that brought nothing (a failed load) ends the walk instead of spinning.
    if (io.blocks().length === before && needsOlderPage(io.blocks(), target, io.hasEarlier())) break
  }
  return pages
}

/** What a transcript row is, for find: a turn's main row, or a piece of its answer at `[start, end)` of the answer text. */
export interface FindRowInfo {
  turn: TurnGroup
  main?: boolean
  answer?: { start: number; end: number; partKey: string; code?: boolean; header?: boolean }
}

/** Whether `turn` holds the block `seq`. */
export function turnHolds(turn: TurnGroup, seq: number): boolean {
  return turn.user?.seq === seq || turn.answer?.seq === seq || turn.work.some((block) => block.seq === seq)
    || !!turn.visuals?.some((block) => block.seq === seq) || turn.approvals.some((block) => block.seq === seq)
}

/** The row to reveal for `target`: an answer piece holding the match, else the turn's main row. A match inside a code
 *  block whose later lines are folded asks for that block to open first (`expand`). */
export function findRowIndex(rows: readonly FindRowInfo[], target: FindTarget, query: string): { index: number; expand?: string } {
  const turnAt = rows.findIndex((row) => row.main && turnHolds(row.turn, target.seq))
  if (turnAt < 0) return { index: -1 }
  const turn = rows[turnAt]!.turn
  if (turn.answer?.seq === target.seq && target.part === 'message') {
    const at = nthMatch(turn.answer.text, query, false, target.occurrence)
    if (at >= 0) {
      let header: { index: number; partKey: string } | null = null
      for (let i = turnAt + 1; i < rows.length && rows[i]!.turn === turn; i++) {
        const piece = rows[i]!.answer
        if (!piece) continue
        if (piece.header) { if (at >= piece.start && at < piece.end) header = { index: i, partKey: piece.partKey }; continue }
        if (at >= piece.start && at < piece.end) return { index: i }
      }
      // Past the code block's first lines: open it, then the piece exists.
      if (header) return { index: header.index, expand: header.partKey }
    }
  }
  return { index: turnAt }
}
