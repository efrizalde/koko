import { diffKinds } from './diffFence.ts'

export function patchSummary(text: string) {
  const lines = text.split(/\r?\n/)
  const kinds = diffKinds(lines)
  const paths = new Set<string>()
  let added = 0, removed = 0
  for (const [i, kind] of kinds.entries()) {
    if (kind === 'add') added++
    if (kind === 'del') removed++
    if (kind !== 'hunk' || !lines[i]!.startsWith('+++ ')) continue
    const next = lines[i]!.slice(4).split('\t')[0]!
    const file = next === '/dev/null' ? lines[i - 1]!.slice(4).split('\t')[0]! : next
    paths.add(file.replace(/^[ab]\//, ''))
  }
  const path = paths.size === 1 ? [...paths][0]! : ''
  const slash = path.lastIndexOf('/')
  return { added, removed, name: paths.size > 1 ? paths.size + ' files' : path.slice(slash + 1) || 'Patch', directory: path.slice(0, Math.max(0, slash)) }
}

export interface HunkCursor { before: number; after: number }

/** Line offsets travel with the virtual chunks. Unnumbered snippets and metadata stay unnumbered. */
export function patchLines(text: string, start?: HunkCursor) {
  let cursor = start && { ...start }
  const lines = text.replace(/\n$/, '').split('\n')
  const rows = diffKinds(lines).map((kind, index) => {
    const line = lines[index]!
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) cursor = { before: Number(hunk[1]), after: Number(hunk[2]) }
    else if (kind === 'hunk' && !line.startsWith('\\ ')) cursor = undefined
    const numbered = cursor && kind !== 'hunk'
    const before = numbered && kind !== 'add' ? cursor!.before++ : null
    const after = numbered && kind !== 'del' ? cursor!.after++ : null
    return { kind, text: line, before, after }
  })
  return { rows, cursor }
}

/** OMP numbers context and removals on the old side, additions on the new side.
 * One gutter mixing both repeats and goes backwards after insertions, so rows
 * carry both columns like a standard diff: context shows its old and new
 * numbers, a removal only the old, an addition only the new. The new-side
 * offset is anchored by addition numbers inside each excerpt; a gap starts a
 * new excerpt whose offset is unknown until its first anchored addition.
 * Gaps between excerpts are meaningful. Never infer the missing side. */
export function numberedToolRows(text: string) {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  type Row = { kind: 'add' | 'del' | 'plain' | 'hunk'; text: string; before: number | null; after: number | null; gap: boolean; sign: string }
  const rows: Row[] = []
  // Segment state between gaps: net change so far, the old cursor, and the
  // excerpt base offset (new minus old at its start) once an addition anchors it.
  let net = 0, lastOld: number | undefined, base: number | undefined
  const segment: Row[] = []
  const flush = () => {
    // Unanchored excerpts read as if nothing before them changed the count.
    const offset = base ?? 0
    let running = 0
    for (const row of segment) {
      if (row.kind === 'plain') row.after = row.before! + offset + running
      else if (row.kind === 'add') running++
      else if (row.kind === 'del') running--
    }
    segment.length = 0
    net = 0; lastOld = undefined; base = undefined
  }
  for (const line of lines) {
    if (line.startsWith('diff ')) {
      flush()
      rows.push({ kind: 'hunk', text: line, before: null, after: null, gap: false, sign: '' })
      continue
    }
    const match = /^([ +-])(\d+)\|/.exec(line)
    if (!match) return null
    const sign = match[1]!
    const n = Number(match[2])
    const kind: Row['kind'] = sign === '+' ? 'add' : sign === '-' ? 'del' : 'plain'
    const gap = sign !== '+' && lastOld !== undefined && n > lastOld + 1
    if (gap) flush()
    if (sign === '+') {
      // The addition sits before old line lastOld + 1 at new line n, which
      // pins the excerpt base offset for every context row around it.
      if (base === undefined && lastOld !== undefined) base = n - (lastOld + 1) - net
      net++
    } else {
      if (sign === '-') net--
      lastOld = n
    }
    const row: Row = { kind, text: line.slice(match[0].length), before: sign === '+' ? null : n, after: sign === '+' ? n : null, gap, sign }
    rows.push(row)
    segment.push(row)
  }
  flush()
  return rows
}

export function patchOffsets(chunks: string[]) {
  let next: HunkCursor | undefined
  return chunks.map((chunk, i) => {
    const start = next
    if (i + 1 < chunks.length) next = chunk.endsWith('\n') ? patchLines(chunk, start).cursor : undefined
    return start
  })
}
