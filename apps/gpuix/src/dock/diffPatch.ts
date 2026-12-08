// Pure patch work for the diff pane's display options: hiding
// whitespace-only changes, finding text across files, and pairing lines for
// the side-by-side layout. Everything reads the unified patch the daemon
// sent; nothing here re-runs git.
import { parseUnifiedDiff, type DiffLine } from '../shared/lib/diff.ts'

const squeeze = (text: string) => text.replace(/\s+/g, '')

/** A hunk whose removed and added lines carry the same text once whitespace is squeezed out. */
export function hunkIsWhitespaceOnly(lines: readonly DiffLine[]): boolean {
  const removed = lines.filter((l) => l.kind === 'del').map((l) => squeeze(l.text)).join('')
  const added = lines.filter((l) => l.kind === 'add').map((l) => squeeze(l.text)).join('')
  return removed === added && (removed.length > 0 || lines.some((l) => l.kind !== 'ctx'))
}

/**
 * The patch with whitespace-only hunks removed, file by file. A file left
 * with no hunks keeps its header and reads as whitespace-only, so the pane
 * can say so instead of showing an empty body.
 */
export function hideWhitespaceOnly(patch: string): { patch: string; hiddenHunks: number; whitespaceOnly: boolean } {
  const files = parseUnifiedDiff(patch)
  if (!files.length) return { patch, hiddenHunks: 0, whitespaceOnly: false }
  let hiddenHunks = 0
  const chunks = patch.split(/(?=^diff --git )/m).filter(Boolean)
  const kept = chunks.map((chunk) => {
    const file = parseUnifiedDiff(chunk)[0]
    if (!file || file.binary || !file.hunks.length) return chunk
    const lines = chunk.split('\n')
    const out: string[] = []
    let hunkIndex = -1
    let skipping = false
    for (const line of lines) {
      if (line.startsWith('@@ ')) {
        hunkIndex++
        skipping = hunkIsWhitespaceOnly(file.hunks[hunkIndex]?.lines ?? [])
        if (skipping) hiddenHunks++
      }
      if (!skipping) out.push(line)
    }
    return out.join('\n')
  })
  const whitespaceOnly = files.every((f) => f.binary || (f.hunks.length > 0 && f.hunks.every((h) => hunkIsWhitespaceOnly(h.lines))))
  return { patch: kept.join(''), hiddenHunks, whitespaceOnly }
}

export interface PatchMatch {
  /** Matching lines, with the hunk context a reader needs to place them. */
  lines: { kind: DiffLine['kind']; text: string; oldNo: number | null; newNo: number | null }[]
  count: number
}

/** Case-insensitive substring matches over a patch's content lines (headers and hunk markers excluded). */
export function findInPatch(patch: string, query: string): PatchMatch {
  const needle = query.trim().toLowerCase()
  if (!needle) return { lines: [], count: 0 }
  const lines: PatchMatch['lines'] = []
  for (const file of parseUnifiedDiff(patch)) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.text.toLowerCase().includes(needle)) lines.push({ kind: line.kind, text: line.text, oldNo: line.oldNo, newNo: line.newNo })
      }
    }
  }
  return { lines, count: lines.length }
}

export interface SplitRow {
  left: DiffLine | null
  right: DiffLine | null
}

/**
 * Side-by-side rows for one hunk: context lines pair with themselves, and a
 * run of removals pairs line-by-line with the run of additions after it
 * (the shorter side pads with blanks).
 */
export function splitRows(lines: readonly DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (line.kind === 'ctx') {
      rows.push({ left: line, right: line })
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i]!.kind === 'del') dels.push(lines[i++]!)
    while (i < lines.length && lines[i]!.kind === 'add') adds.push(lines[i++]!)
    if (!dels.length && !adds.length) {
      // A lone addition run the loop above already consumed; guard against no progress.
      rows.push({ left: null, right: line })
      i++
      continue
    }
    for (let n = 0; n < Math.max(dels.length, adds.length); n++) rows.push({ left: dels[n] ?? null, right: adds[n] ?? null })
  }
  return rows
}
