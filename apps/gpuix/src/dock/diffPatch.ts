// Pure patch work for the diff pane's display options: hiding
// whitespace-only changes, finding text across files, pairing lines for
// the side-by-side layout, and word-level segments inside a paired line.
// Everything reads the unified patch the daemon sent; nothing here
// re-runs git.
import { parseUnifiedDiff, type DiffHunk, type DiffLine } from '../shared/lib/diff.ts'

const squeeze = (text: string) => text.replace(/\s+/g, '')

/** A hunk whose removed and added lines carry the same text once whitespace is squeezed out. */
export function hunkIsWhitespaceOnly(lines: readonly DiffLine[]): boolean {
  const removed = lines.filter((l) => l.kind === 'del').map((l) => squeeze(l.text)).join('')
  const added = lines.filter((l) => l.kind === 'add').map((l) => squeeze(l.text)).join('')
  return removed === added && (removed.length > 0 || lines.some((l) => l.kind !== 'ctx'))
}

/**
 * One hunk body with whitespace-only line pairs read as context: a removed
 * line paired with the added line in the same position of its run, when the
 * two carry the same text once whitespace is squeezed out. The pair becomes
 * one context line in the added spelling, so hunk counts and line numbers
 * stay exact and the real changes around it stay put.
 */
function ignoreWhitespaceLines(body: readonly string[]): { lines: string[]; hidden: number } {
  const lines: string[] = []
  let hidden = 0
  let i = 0
  while (i < body.length) {
    if (!body[i]!.startsWith('-')) {
      lines.push(body[i++]!)
      continue
    }
    const dels: string[] = []
    while (i < body.length && body[i]!.startsWith('-')) dels.push(body[i++]!)
    const adds: string[] = []
    while (i < body.length && body[i]!.startsWith('+')) adds.push(body[i++]!)
    const paired = new Set<number>()
    dels.forEach((del, n) => {
      const add = adds[n]
      if (add !== undefined && squeeze(del.slice(1)) === squeeze(add.slice(1))) paired.add(n)
    })
    dels.forEach((del, n) => lines.push(paired.has(n) ? ` ${adds[n]!.slice(1)}` : del))
    adds.forEach((add, n) => {
      if (!paired.has(n)) lines.push(add)
    })
    hidden += paired.size
  }
  return { lines, hidden }
}

/**
 * The patch with whitespace-only changes ignored, file by file: whole
 * whitespace-only hunks fold away, and inside a mixed hunk the
 * whitespace-only line pairs read as context. A file left with no hunks
 * keeps its header and reads as whitespace-only, so the pane can say so
 * instead of showing an empty body.
 */
export function hideWhitespaceOnly(patch: string): { patch: string; hiddenHunks: number; hiddenLines: number; whitespaceOnly: boolean } {
  const files = parseUnifiedDiff(patch)
  if (!files.length) return { patch, hiddenHunks: 0, hiddenLines: 0, whitespaceOnly: false }
  let hiddenHunks = 0
  let hiddenLines = 0
  const chunks = patch.split(/(?=^diff --git )/m).filter(Boolean)
  const kept = chunks.map((chunk) => {
    const file = parseUnifiedDiff(chunk)[0]
    if (!file || file.binary || !file.hunks.length) return chunk
    const out: string[] = []
    let hunkIndex = -1
    let hunk: string[] | null = null
    const flush = () => {
      if (!hunk) return
      if (hunkIsWhitespaceOnly(file.hunks[hunkIndex]?.lines ?? [])) hiddenHunks++
      else {
        const ignored = ignoreWhitespaceLines(hunk.slice(1))
        hiddenLines += ignored.hidden
        out.push(hunk[0]!, ...ignored.lines)
      }
      hunk = null
    }
    for (const line of chunk.split('\n')) {
      if (line.startsWith('@@ ')) {
        flush()
        hunkIndex++
        hunk = [line]
      } else if (hunk) hunk.push(line)
      else out.push(line)
    }
    flush()
    return out.join('\n')
  })
  const whitespaceOnly = files.every((f) => f.binary || (f.hunks.length > 0 && f.hunks.every((h) => hunkIsWhitespaceOnly(h.lines))))
  return { patch: kept.join(''), hiddenHunks, hiddenLines, whitespaceOnly }
}

/** One line naming what the whitespace filter hid, or null when it hid nothing. */
export function whitespaceHiddenLabel(hiddenHunks: number, hiddenLines: number): string | null {
  const parts = [
    hiddenHunks > 0 ? `${hiddenHunks} whitespace-only ${hiddenHunks === 1 ? 'hunk' : 'hunks'}` : '',
    hiddenLines > 0 ? `${hiddenLines} whitespace-only ${hiddenLines === 1 ? 'line' : 'lines'}` : '',
  ].filter(Boolean)
  return parts.length ? `${parts.join(' and ')} hidden.` : null
}

/**
 * One hunk of a single-file patch as a self-contained fragment: the file
 * header plus that hunk, bounded by the `@@` header counts so a deleted
 * line whose text starts with `--` cannot pose as a file header. Null when
 * the patch is not one file or the hunk is missing or incomplete. Binary,
 * rename and mode patches return null and stage by file instead.
 */
export function hunkPatch(patch: string, hunkIndex: number): string | null {
  const lines = patch.split('\n')
  const header: string[] = []
  let index = -1
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (!hunk) {
      if (index >= 0) return null
      if (line.startsWith('diff --git ') && header.length) return null
      if (/^(rename|copy|old mode|new mode|Binary files|GIT binary patch)/.test(line)) return null
      if (line) header.push(line)
      continue
    }
    index++
    let oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2])
    let newLeft = hunk[4] === undefined ? 1 : Number(hunk[4])
    const body = [line]
    let j = i + 1
    while (j < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const bodyLine = lines[j]!
      if (bodyLine.startsWith('\\')) { body.push(bodyLine); j++; continue }
      if (bodyLine.startsWith('-')) oldLeft--
      else if (bodyLine.startsWith('+')) newLeft--
      else if (bodyLine.startsWith(' ') || bodyLine === '') { oldLeft--; newLeft-- }
      else return null
      if (oldLeft < 0 || newLeft < 0) return null
      body.push(bodyLine)
      j++
    }
    if (oldLeft !== 0 || newLeft !== 0) return null
    // A no-newline marker after the counted body belongs to this hunk.
    if (lines[j]?.startsWith('\\')) { body.push(lines[j]!); j++ }
    if (index === hunkIndex) return [...header, ...body].join('\n') + '\n'
    i = j - 1
  }
  return null
}

/** A picked line range, numbered on one side like a line comment. */
export interface PickedRange {
  side: 'new' | 'old'
  startLine: number
  endLine: number
}

/**
 * The rows a pick covers, as `hunk:line` keys for the highlight. The span
 * runs from the first picked row to the last inside each hunk, so changed
 * lines between the ends that ride along in `lineRangePatch` read as picked
 * too. A pick across hunks highlights each hunk's part; staging refuses it.
 */
export function pickedRows(hunks: readonly DiffHunk[], pick: PickedRange): Set<string> {
  const lo = Math.min(pick.startLine, pick.endLine)
  const hi = Math.max(pick.startLine, pick.endLine)
  const rows = new Set<string>()
  hunks.forEach((hunk, hiIndex) => {
    const picked = hunk.lines
      .map((line, index) => ({ index, no: pick.side === 'new' ? line.newNo : line.oldNo }))
      .filter((line) => line.no !== null && line.no >= lo && line.no <= hi)
    if (!picked.length) return
    for (let index = picked[0]!.index; index <= picked.at(-1)!.index; index++) rows.add(`${hiIndex}:${index}`)
  })
  return rows
}

export type LineRangeVerdict =
  | { ok: true; patch: string; hunkIndex: number; changed: number }
  | { ok: false; reason: string }

/**
 * A selected range of lines inside one hunk as a self-contained fragment
 * (#109), for staging or unstaging part of a hunk. The range names lines on
 * one side, like a line comment; changed lines between its ends ride along.
 * Unselected removals become context and unselected additions drop out,
 * which is how interactive staging reads the same pick. A range across
 * hunks, a range with no changed lines, and a partial pick in a hunk that
 * ends without a
 * newline are refused with the reason, never staged in part.
 */
export function lineRangePatch(patch: string, side: 'new' | 'old', startLine: number, endLine: number): LineRangeVerdict {
  const whole = { ok: false, reason: 'This file stages as a whole file.' } as const
  const lines = patch.split('\n')
  const header: string[] = []
  const hunks: { oldStart: number; newStart: number; suffix: string; body: { raw: string; kind: 'ctx' | 'add' | 'del' | 'marker'; oldNo: number | null; newNo: number | null }[] }[] = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line)
    if (!hunk) {
      if (hunks.length && line) return whole
      if (line.startsWith('diff --git ') && header.length) return whole
      if (/^(rename|copy|old mode|new mode|Binary files|GIT binary patch)/.test(line)) return whole
      if (line) header.push(line)
      continue
    }
    let oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2])
    let newLeft = hunk[4] === undefined ? 1 : Number(hunk[4])
    let oldNo = Number(hunk[1])
    let newNo = Number(hunk[3])
    const body: typeof hunks[number]['body'] = []
    let j = i + 1
    while (j < lines.length && (oldLeft > 0 || newLeft > 0)) {
      const raw = lines[j]!
      if (raw.startsWith('\\')) { body.push({ raw, kind: 'marker', oldNo: null, newNo: null }); j++; continue }
      if (raw.startsWith('-')) { body.push({ raw, kind: 'del', oldNo: oldNo++, newNo: null }); oldLeft-- }
      else if (raw.startsWith('+')) { body.push({ raw, kind: 'add', oldNo: null, newNo: newNo++ }); newLeft-- }
      else if (raw.startsWith(' ') || raw === '') { body.push({ raw, kind: 'ctx', oldNo: oldNo++, newNo: newNo++ }); oldLeft--; newLeft-- }
      else return whole
      if (oldLeft < 0 || newLeft < 0) return whole
      j++
    }
    if (oldLeft !== 0 || newLeft !== 0) return whole
    if (lines[j]?.startsWith('\\')) { body.push({ raw: lines[j]!, kind: 'marker', oldNo: null, newNo: null }); j++ }
    hunks.push({ oldStart: Number(hunk[1]), newStart: Number(hunk[3]), suffix: hunk[5]!, body })
    i = j - 1
  }
  const lo = Math.min(startLine, endLine)
  const hi = Math.max(startLine, endLine)
  const picked = hunks.flatMap((hunk, hunkIndex) => hunk.body
    .map((line, index) => ({ hunkIndex, index, no: side === 'new' ? line.newNo : line.oldNo }))
    .filter((line) => line.no !== null && line.no >= lo && line.no <= hi))
  if (!picked.length) return { ok: false, reason: 'Pick lines the diff shows.' }
  if (picked[0]!.hunkIndex !== picked.at(-1)!.hunkIndex) return { ok: false, reason: 'Pick lines inside one hunk. Stage a whole hunk for more.' }
  const hunkIndex = picked[0]!.hunkIndex
  const hunk = hunks[hunkIndex]!
  const from = picked[0]!.index
  const to = picked.at(-1)!.index
  const changedIn = (a: number, b: number) => hunk.body.slice(a, b + 1).filter((line) => line.kind === 'add' || line.kind === 'del').length
  const changed = changedIn(from, to)
  if (!changed) return { ok: false, reason: 'That range has no changed lines.' }
  if (changed < changedIn(0, hunk.body.length - 1) && hunk.body.some((line) => line.kind === 'marker')) {
    return { ok: false, reason: 'This hunk ends without a newline. Stage the whole hunk instead.' }
  }
  const out: string[] = []
  let oldCount = 0
  let newCount = 0
  hunk.body.forEach((line, index) => {
    const selected = index >= from && index <= to
    if (line.kind === 'marker') { out.push(line.raw); return }
    if (line.kind === 'add' && !selected) return
    out.push(line.kind === 'del' && !selected ? ` ${line.raw.slice(1)}` : line.raw)
    if (line.kind !== 'add') oldCount++
    if (!(line.kind === 'del' && selected)) newCount++
  })
  const head = `@@ -${hunk.oldStart},${oldCount} +${hunk.newStart},${newCount} @@${hunk.suffix}`
  return { ok: true, patch: [...header, head, ...out].join('\n') + '\n', hunkIndex, changed }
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

/** Find matches for the visible files only. Loaded patches outlive a path filter change, so a filtered out file must not add to the count beside Find in diff. */
export function findInVisiblePatches(patches: ReadonlyMap<string, string>, visiblePaths: readonly string[], query: string): Map<string, PatchMatch> {
  const map = new Map<string, PatchMatch>()
  for (const path of visiblePaths) {
    const patch = patches.get(path)
    if (patch !== undefined) map.set(path, findInPatch(patch, query))
  }
  return map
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

export type PatchCopyVerdict = { ok: true; patch: string } | { ok: false; reason: string }

/**
 * Whether a fetched diff can be copied as a patch that applies cleanly to
 * its base. A truncated patch or one carrying binary files (whose hunks
 * carry no bytes to apply) is refused outright, never copied in part.
 */
export function patchCopyVerdict(diff: { patch: string; patch_truncated?: boolean; files: readonly { path: string; binary: boolean }[] }): PatchCopyVerdict {
  if (!diff.files.length || !diff.patch.trim()) return { ok: false, reason: 'Nothing to copy: this source has no changes.' }
  if (diff.patch_truncated) return { ok: false, reason: 'This diff is too large to copy in full, so no patch was copied.' }
  const binary = diff.files.filter((file) => file.binary)
  if (binary.length) return { ok: false, reason: `Binary files cannot ride in a copied patch (${binary.map((file) => file.path).join(', ')}), so no patch was copied.` }
  return { ok: true, patch: diff.patch.endsWith('\n') ? diff.patch : `${diff.patch}\n` }
}

// Count context rows too. Only patch body lines contribute to the code width.
export function diffViewport(patch: string) {
  let rows = 0, columns = 0
  for (let start = 0; start < patch.length; rows++) {
    const newline = patch.indexOf('\n', start)
    const end = newline < 0 ? patch.length : newline
    if (' +-'.includes(patch[start]!)) {
      const line = patch.slice(start + 1, end)
      const width = line.length + (line.match(/\t/g)?.length ?? 0) * 3 + (line.match(/[\u2e80-\u9fff\uac00-\ud7af\uff01-\uff60]/g)?.length ?? 0)
      columns = Math.max(columns, width)
    }
    start = end + 1
  }
  return { bounded: rows > 200, columns }
}

export interface WordSegment {
  text: string
  changed: boolean
}

const WORD_TOKEN = /[\p{L}\p{N}_$]+|\s+|./gsu
/** Lines past this many tokens keep the plain row tint: the LCS table stays bounded. */
const WORD_TOKEN_CAP = 240

function mergeSegments(tokens: readonly string[], changed: ReadonlySet<number>): WordSegment[] {
  const out: WordSegment[] = []
  tokens.forEach((text, i) => {
    const last = out[out.length - 1]
    if (last && last.changed === changed.has(i)) last.text += text
    else out.push({ text, changed: changed.has(i) })
  })
  return out
}

/**
 * Word-level segments for one removed/added line pair (#302): tokens the
 * two lines share stay plain, the rest read as changed. A pair with too
 * little in common (a rewrite, not an edit) or past the token cap returns
 * plain segments, so the highlight never claims the whole line changed
 * token by token when the row tint already says that.
 */
export function wordDiffSegments(removed: string, added: string): { removed: WordSegment[]; added: WordSegment[] } {
  const plain = { removed: [{ text: removed, changed: false }], added: [{ text: added, changed: false }] }
  const a = removed.match(WORD_TOKEN) ?? []
  const b = added.match(WORD_TOKEN) ?? []
  if (!a.length || !b.length || a.length > WORD_TOKEN_CAP || b.length > WORD_TOKEN_CAP) return plain
  // LCS lengths, row by row; only the table is kept for the backtrack.
  const table: Uint16Array[] = [new Uint16Array(b.length + 1)]
  for (let i = 1; i <= a.length; i++) {
    const row = new Uint16Array(b.length + 1)
    const prev = table[i - 1]!
    for (let j = 1; j <= b.length; j++) row[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! + 1 : Math.max(prev[j]!, row[j - 1]!)
    table.push(row)
  }
  const shared = table[a.length]![b.length]!
  // Whitespace-only sharing is not an edit worth picking out.
  const sharedWords = (() => {
    let n = 0
    let i = a.length
    let j = b.length
    while (i > 0 && j > 0) {
      if (a[i - 1] === b[j - 1]) { if (a[i - 1]!.trim()) n++; i--; j-- }
      else if (table[i - 1]![j]! >= table[i]![j - 1]!) i--
      else j--
    }
    return n
  })()
  if (!sharedWords || shared / Math.max(a.length, b.length) < 0.25) return plain
  const keptA = new Set<number>()
  const keptB = new Set<number>()
  let i = a.length
  let j = b.length
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) { keptA.add(i - 1); keptB.add(j - 1); i--; j-- }
    else if (table[i - 1]![j]! >= table[i]![j - 1]!) i--
    else j--
  }
  const changedA = new Set(a.map((_, n) => n).filter((n) => !keptA.has(n)))
  const changedB = new Set(b.map((_, n) => n).filter((n) => !keptB.has(n)))
  return { removed: mergeSegments(a, changedA), added: mergeSegments(b, changedB) }
}

/**
 * Segments per line of one hunk, keyed by the line object: each run of
 * removals pairs index-by-index with the additions after it (the split
 * layout's pairing), and unpaired lines get no entry.
 */
export function hunkWordSegments(lines: readonly DiffLine[]): Map<DiffLine, WordSegment[]> {
  const out = new Map<DiffLine, WordSegment[]>()
  for (const row of splitRows(lines)) {
    if (!row.left || !row.right || row.left.kind !== 'del' || row.right.kind !== 'add') continue
    const segments = wordDiffSegments(row.left.text, row.right.text)
    out.set(row.left, segments.removed)
    out.set(row.right, segments.added)
  }
  return out
}
