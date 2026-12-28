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
  /** The range quoted more than the cap, so `quoted` holds only its first lines. */
  truncated?: boolean
  text: string
  /** The quoted lines no longer sit at this anchor in the current diff. */
  stale: boolean
  /** The diff source the comment was anchored in; only that source revalidates it. */
  source: string
}

export const MAX_DIFF_COMMENTS = 50
/** A range longer than this quotes its first lines and says so in the block. */
export const MAX_QUOTED_LINES = 100
/** Threads whose queued comments are kept across restarts. */
export const MAX_DIFF_COMMENT_THREADS = 100

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isName = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const isLineNo = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0

function parseStoredComment(value: unknown): DiffComment | null {
  if (!isRecord(value)) return null
  const { id, path, side, startLine, endLine, quoted, truncated, text, stale, source } = value
  if (!isName(id) || !isName(path) || !isName(source) || typeof text !== 'string') return null
  if (truncated !== undefined && typeof truncated !== 'boolean') return null
  if (side !== 'new' && side !== 'old') return null
  if (!isLineNo(startLine) || !isLineNo(endLine) || endLine < startLine) return null
  if (typeof stale !== 'boolean') return null
  if (!Array.isArray(quoted) || !quoted.length || quoted.length > MAX_QUOTED_LINES) return null
  const lines: QuotedLine[] = []
  for (const line of quoted) {
    if (!isRecord(line) || typeof line.text !== 'string') return null
    if (line.kind !== 'add' && line.kind !== 'del' && line.kind !== 'ctx') return null
    lines.push({ kind: line.kind, text: line.text })
  }
  return { id, path, side, startLine, endLine, quoted: lines, ...(truncated ? { truncated: true } : {}), text, stale, source }
}

/**
 * Queued comments read back from the saved UI state, by thread. The state
 * file is plain JSON the user can edit, so anything that does not match the
 * comment shape is dropped instead of trusted, and the same caps the live
 * queue enforces apply here.
 */
export function parseStoredDiffComments(value: unknown): Record<string, DiffComment[]> {
  if (!isRecord(value)) return {}
  const queues: Record<string, DiffComment[]> = {}
  for (const [threadId, stored] of Object.entries(value)) {
    if (!isName(threadId) || !Array.isArray(stored)) continue
    const seen = new Set<string>()
    const comments: DiffComment[] = []
    for (const entry of stored) {
      const comment = parseStoredComment(entry)
      if (!comment || seen.has(comment.id)) continue
      seen.add(comment.id)
      comments.push(comment)
      if (comments.length >= MAX_DIFF_COMMENTS) break
    }
    if (comments.length) queues[threadId] = comments
    if (Object.keys(queues).length >= MAX_DIFF_COMMENT_THREADS) break
  }
  return queues
}

const lineNo = (line: DiffLine, side: DiffCommentSide) => (side === 'new' ? line.newNo : line.oldNo)

/**
 * Every line of one file in a patch, in patch order. A per-file patch is
 * the fallback when its header path differs from the comment path (a group
 * thread prefixes the repository, the patch does not). A multi-file patch
 * with no matching file quotes nothing: borrowing another file's lines
 * would re-point a comment at code the user never saw.
 */
export function patchLines(patch: string, path: string): DiffLine[] {
  const files = parseUnifiedDiff(patch)
  const file = files.find((f) => f.path === path) ?? (files.length === 1 ? files[0] : undefined)
  return file ? file.hunks.flatMap((hunk) => hunk.lines) : []
}

/**
 * Where a comment path lands when a patch renames its file, else null. A
 * group thread prefixes the repository on the comment path while the patch
 * header does not, so the prefix carries over to the new path.
 */
export function renamedCommentPath(commentPath: string, patch: string): string | null {
  const file = parseUnifiedDiff(patch).find(
    (f) => f.oldPath && (commentPath === f.oldPath || commentPath.endsWith(`/${f.oldPath}`)),
  )
  if (!file?.oldPath) return null
  const next = commentPath.slice(0, commentPath.length - file.oldPath.length) + file.path
  return next !== commentPath ? next : null
}

/**
 * The lines a range quotes: patch lines on `side` whose number falls in the
 * range, in patch order. A new-side range quotes added and context lines; an
 * old-side range quotes removed and context lines.
 */
export function quoteRange(patch: string, path: string, side: DiffCommentSide, startLine: number, endLine: number, limit = MAX_QUOTED_LINES): QuotedLine[] {
  const [lo, hi] = startLine <= endLine ? [startLine, endLine] : [endLine, startLine]
  return patchLines(patch, path)
    .filter((line) => {
      const no = lineNo(line, side)
      return no != null && no >= lo && no <= hi
    })
    .slice(0, limit)
    .map((line) => ({ kind: line.kind, text: line.text }))
}

/**
 * Whether the quote stops at the cap while the range runs past it. Comments
 * queued before the flag existed carry no marker, so a full quote inside a
 * wider range reads as truncated there too.
 */
export function diffCommentTruncated(comment: Pick<DiffComment, 'startLine' | 'endLine' | 'quoted' | 'truncated'>): boolean {
  return comment.truncated ?? (comment.quoted.length >= MAX_QUOTED_LINES && comment.endLine - comment.startLine + 1 > MAX_QUOTED_LINES)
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

/**
 * The first line a comment can start on one side: its first changed line,
 * else its first context line, else null when the side shows no lines.
 * The editor side switch lands here, so a keyboard start can reach removed
 * lines and not only the side the first changed line happened to be on.
 */
export function firstLineOnSide(patch: string, path: string, side: DiffCommentSide): number | null {
  const lines = patchLines(patch, path)
  const numbered = (line: DiffLine) => (lineNo(line, side) ?? 0) >= 1
  const changed = lines.find((line) => line.kind === (side === 'new' ? 'add' : 'del') && numbered(line))
  const first = changed ?? lines.find(numbered)
  return first ? lineNo(first, side) : null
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
  // A rename keeps the file, so the comment follows it to the new path and
  // revalidates there. Without this the comment stays anchored to a path
  // no file has, never revalidates, and never shows under its file again.
  const renamedPath = renamedCommentPath(comment.path, patch)
  const base = renamedPath ? { ...comment, path: renamedPath } : comment
  if (!base.quoted.length) return { ...base, stale: true }
  const atRange = quoteRange(patch, base.path, base.side, base.startLine, base.endLine)
  if (sameQuote(atRange, base.quoted)) return base.stale ? { ...base, stale: false } : base
  const lines = patchLines(patch, base.path).filter((line) => lineNo(line, base.side) != null)
  const matches: number[] = []
  for (let i = 0; i + base.quoted.length <= lines.length; i++) {
    const window = lines.slice(i, i + base.quoted.length)
    // The block must be contiguous in the side's numbering, not stitched
    // across hunks that happen to hold the same text.
    const contiguous = window.every((line, j) => j === 0 || lineNo(line, base.side) === lineNo(window[j - 1]!, base.side)! + 1)
    if (contiguous && sameQuote(window, base.quoted)) matches.push(lineNo(window[0]!, base.side)!)
  }
  if (matches.length === 1) {
    const startLine = matches[0]!
    // Keep the range width: a truncated quote holds fewer lines than the
    // range spans, and shrinking the range would hide the truncation.
    return { ...base, startLine, endLine: startLine + (base.endLine - base.startLine), stale: false }
  }
  return base.stale && base === comment ? base : { ...base, stale: true }
}

/**
 * Recheck a historical comment (anchored in one turn or commit) against the
 * thread patch, which is cumulative since the thread started. Each run of
 * added lines in the quote must still appear in that patch as one
 * contiguous block; when a run does not, a later turn changed or removed
 * those lines, so the comment goes stale. Context lines in the quote prove
 * nothing either way (hunk context is trimmed in the cumulative patch), so
 * they are skipped, and a quote with no added lines, or a removed-lines
 * quote, stays as it is rather than going stale on a guess. This never
 * un-stales or moves a comment: the thread patch numbers lines as they are
 * now, not as the anchored turn numbered them.
 */
export function staleAgainstThreadPatch(comment: DiffComment, patch: string): DiffComment {
  if (comment.stale || comment.side !== 'new') return comment
  // A rename in the cumulative patch keeps the file, so the comment follows
  // it to the new path before the recheck. Without this the old path never
  // matches the patch, the quoted lines are never rechecked, and a changed
  // line under the new name stays fresh.
  const renamedPath = renamedCommentPath(comment.path, patch)
  const base = renamedPath ? { ...comment, path: renamedPath } : comment
  const runs: string[][] = []
  for (const [i, line] of base.quoted.entries()) {
    if (line.kind !== 'add') continue
    // A context line between added lines ends the run: the cumulative patch
    // may trim that context, so the runs need not stay joined there.
    if (i > 0 && base.quoted[i - 1]!.kind === 'add') runs[runs.length - 1]!.push(line.text)
    else runs.push([line.text])
  }
  if (!runs.length) return base
  const files = parseUnifiedDiff(patch)
  if (files.length > 1 && !files.some((f) => base.path === f.path || base.path.endsWith(`/${f.path}`))) return base
  const lines = patchLines(patch, base.path).filter((line) => line.newNo != null)
  const present = (run: string[]) => {
    for (let i = 0; i + run.length <= lines.length; i++) {
      const window = lines.slice(i, i + run.length)
      const contiguous = window.every((line, j) => j === 0 || line.newNo === window[j - 1]!.newNo! + 1)
      if (contiguous && window.every((line, j) => line.text === run[j])) return true
    }
    return false
  }
  return runs.every(present) ? base : { ...base, stale: true }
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
  if (diffCommentTruncated(comment)) parts.push(`Quote truncated to the first ${MAX_QUOTED_LINES} lines of this range.`)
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
