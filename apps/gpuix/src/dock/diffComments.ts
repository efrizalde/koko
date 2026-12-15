// Line-anchored review comments on a diff (#105): the user clicks a diff
// line (or picks a range in the editor), writes a note, and queues it. The
// queue is local to the client until "Send to composer" inserts one
// structured block per comment into the thread's draft; nothing sends on
// its own. A comment anchors by file, side, line range, and the exact
// quoted lines, so a refresh can prove the anchor still names the same
// code — or mark the comment stale instead of guessing a new anchor.
import { parseUnifiedDiff, type DiffLine } from '../shared/lib/diff.ts'

/** Which numbering the range uses: `new` for added/context lines, `old` for removed ones. */
export type DiffCommentSide = 'new' | 'old'

export interface QuotedLine {
  kind: DiffLine['kind']
  text: string
}

export interface DiffComment {
  id: string
  path: string
  side: DiffCommentSide
  startLine: number
  endLine: number
  /** The exact lines the comment was started on, with their diff kinds. */
  quoted: QuotedLine[]
  text: string
  /** The quoted lines no longer sit at this anchor in the current diff. */
  stale: boolean
  /** The diff source the comment was anchored in; only that source revalidates it. */
  source: string
}

export const MAX_DIFF_COMMENTS = 50
/** A range longer than this quotes its first lines and says so in the block. */
export const MAX_QUOTED_LINES = 100

const lineNo = (line: DiffLine, side: DiffCommentSide) => (side === 'new' ? line.newNo : line.oldNo)

/** Every line of one file in a patch, in patch order. */
export function patchLines(patch: string, path: string): DiffLine[] {
  const file = parseUnifiedDiff(patch).find((f) => f.path === path) ?? parseUnifiedDiff(patch)[0]
  return file ? file.hunks.flatMap((hunk) => hunk.lines) : []
}

/**
 * The lines a range quotes: patch lines on `side` whose number falls in the
 * range, in patch order. A new-side range quotes added and context lines; an
 * old-side range quotes removed and context lines.
 */
export function quoteRange(patch: string, path: string, side: DiffCommentSide, startLine: number, endLine: number): QuotedLine[] {
  const [lo, hi] = startLine <= endLine ? [startLine, endLine] : [endLine, startLine]
  return patchLines(patch, path)
    .filter((line) => {
      const no = lineNo(line, side)
      return no != null && no >= lo && no <= hi
    })
    .slice(0, MAX_QUOTED_LINES)
    .map((line) => ({ kind: line.kind, text: line.text }))
}

/** The first changed line of a file, for the keyboard-only start. */
export function firstChangedLine(patch: string, path: string): { side: DiffCommentSide; line: number } | null {
  for (const line of patchLines(patch, path)) {
    if (line.kind === 'add' && line.newNo != null) return { side: 'new', line: line.newNo }
    if (line.kind === 'del' && line.oldNo != null) return { side: 'old', line: line.oldNo }
  }
  const ctx = patchLines(patch, path).find((line) => line.newNo != null)
  return ctx ? { side: 'new', line: ctx.newNo! } : null
}

const sameQuote = (a: readonly QuotedLine[], b: readonly QuotedLine[]) =>
  a.length === b.length && a.every((line, i) => line.kind === b[i]!.kind && line.text === b[i]!.text)

/**
 * Re-anchor a comment against a refreshed patch. The anchor holds when the
 * same range still quotes the same lines. When the quoted block moved as
 * one piece to exactly one other range on the same side, the comment
 * follows its quoted lines. Anything else — the lines changed, vanished,
 * or now match in several places — marks the comment stale rather than
 * re-pointing it at code the user never saw.
 */
export function reanchorComment(comment: DiffComment, patch: string): DiffComment {
  if (!comment.quoted.length) return { ...comment, stale: true }
  const atRange = quoteRange(patch, comment.path, comment.side, comment.startLine, comment.endLine)
  if (sameQuote(atRange, comment.quoted)) return comment.stale ? { ...comment, stale: false } : comment
  const lines = patchLines(patch, comment.path).filter((line) => lineNo(line, comment.side) != null)
  const matches: number[] = []
  for (let i = 0; i + comment.quoted.length <= lines.length; i++) {
    const window = lines.slice(i, i + comment.quoted.length)
    // The block must be contiguous in the side's numbering, not stitched
    // across hunks that happen to hold the same text.
    const contiguous = window.every((line, j) => j === 0 || lineNo(line, comment.side) === lineNo(window[j - 1]!, comment.side)! + 1)
    if (contiguous && sameQuote(window, comment.quoted)) matches.push(lineNo(window[0]!, comment.side)!)
  }
  if (matches.length === 1) {
    const startLine = matches[0]!
    return { ...comment, startLine, endLine: startLine + comment.quoted.length - 1, stale: false }
  }
  return comment.stale ? comment : { ...comment, stale: true }
}

/** `src/a.ts:3-5`, one line as `src/a.ts:3`; old-side ranges say so. */
export function diffCommentLabel(comment: Pick<DiffComment, 'path' | 'side' | 'startLine' | 'endLine'>): string {
  const range = comment.endLine > comment.startLine ? `${comment.startLine}-${comment.endLine}` : `${comment.startLine}`
  return `${comment.path}:${range}${comment.side === 'old' ? ' (removed lines)' : ''}`
}

const marker = (kind: DiffLine['kind']) => (kind === 'add' ? '+' : kind === 'del' ? '-' : ' ')

/**
 * One comment as it lands in the composer: a header naming the file and
 * range, the quoted lines as a diff fence (markers kept, so removed and
 * added lines stay distinct), an explicit stale note when the code has
 * moved on, then the user's words.
 */
export function serializeDiffComment(comment: DiffComment): string {
  const anchor = comment.endLine > comment.startLine ? `#L${comment.startLine}-L${comment.endLine}` : `#L${comment.startLine}`
  const range = comment.endLine > comment.startLine ? `lines ${comment.startLine}-${comment.endLine}` : `line ${comment.startLine}`
  const side = comment.side === 'old' ? ', removed lines' : ''
  const quoted = comment.quoted.map((line) => `${marker(line.kind)}${line.text}`)
  const longestRun = Math.max(0, ...quoted.flatMap((line) => [...line.matchAll(/`+/g)].map((m) => m[0].length)))
  const fence = '`'.repeat(Math.max(3, longestRun + 1))
  const parts = [
    `Review comment on \`${comment.path}${anchor}\` (${range}${side}):`,
    `${fence}diff`,
    ...quoted,
    fence,
  ]
  if (comment.stale) parts.push('This comment refers to code that has changed since it was written; check whether it still applies.')
  if (comment.text.trim()) parts.push('', comment.text.trim())
  return parts.join('\n')
}

/**
 * The whole queue as composer text: one block per comment, then the
 * handoff rule — the agent changes code, the human resolves the comments.
 */
export function serializeDiffComments(comments: readonly DiffComment[]): string {
  if (!comments.length) return ''
  return [
    ...comments.map(serializeDiffComment),
    'Address these review comments in code. Do not resolve or reply to the comments; I will resolve them.',
  ].join('\n\n')
}
