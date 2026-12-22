// "Where you left off": the last turn this device showed of each thread, and the newest event in it then. While a thread is
// on screen its mark follows the newest turn; the transcript reads the mark once when the thread opens, so a return after
// new turns arrived draws a wavy line under the last turn already seen and it stays put for the visit. When that turn kept
// going after the reader left (its newest event is past the mark), the line goes above it instead, so nothing unread sits
// above the line. Kept with the desktop's other preferences
// (`shell/persist.ts`), newest few hundred threads only.
import { load, save } from '../shell/persist.ts'

const KEY = 'koko.transcript.leftOff'
/** Threads remembered; the least recently seen fall off. */
export const LEFT_OFF_CAP = 400

export interface LeftOffMark {
  turnId: string
  /** The newest event seq of that turn when it was last shown; older marks have none. */
  seq?: number
  /** When this device last showed the thread (epoch ms), for pruning. */
  at: number
}

export type LeftOffMarks = Record<string, LeftOffMark>

let marks: LeftOffMarks | null = null
const all = (): LeftOffMarks => (marks ??= load<LeftOffMarks>(KEY, {}))

/** Where the reader last was in this thread, or null. */
export function leftOffTurn(threadId: string): LeftOffMark | null {
  return all()[threadId] ?? null
}

/** Record that the reader has seen `threadId` up to `seq` in `turnId`. */
export function rememberLeftOff(threadId: string, turnId: string, seq?: number, now = Date.now()) {
  const current = all()[threadId]
  if (current?.turnId === turnId && current.seq === seq) return
  marks = withMark(all(), threadId, { turnId, at: now, ...(seq === undefined ? {} : { seq }) })
  save(KEY, marks)
}

/** `marks` with one thread's mark set, dropping the least recently seen past the cap. */
export function withMark(current: LeftOffMarks, threadId: string, mark: LeftOffMark, cap = LEFT_OFF_CAP): LeftOffMarks {
  const next: LeftOffMarks = { ...current, [threadId]: mark }
  const ids = Object.keys(next)
  if (ids.length <= cap) return next
  for (const id of ids.sort((a, b) => next[a]!.at - next[b]!.at).slice(0, ids.length - cap)) delete next[id]
  return next
}

export interface LeftOffLine {
  /** The turn to draw the line under. */
  turnId: string
  /** Turns after the line: what arrived since the reader left. */
  newer: number
  /** When the reader was last here (epoch ms). */
  at: number
}

/**
 * The line for this visit: under the marked turn when it is loaded and a newer turn follows; under the turn before it
 * when the marked turn has events newer than the mark. `lastSeq` is a turn's newest event seq.
 */
export function leftOffAfter<T extends { turnId: string }>(turns: readonly T[], mark: LeftOffMark | null, lastSeq?: (turn: T) => number): LeftOffLine | null {
  if (!mark) return null
  let at = turns.findIndex((turn) => turn.turnId === mark.turnId)
  if (at < 0) return null
  if (mark.seq !== undefined && lastSeq && lastSeq(turns[at]!) > mark.seq) at--
  return at >= 0 && at < turns.length - 1 ? { turnId: turns[at]!.turnId, newer: turns.length - 1 - at, at: mark.at } : null
}
