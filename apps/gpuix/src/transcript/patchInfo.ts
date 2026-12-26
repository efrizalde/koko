import { diffKinds } from './diffFence.ts'

function headerPath(text: string, start: number, newline: number) {
  const end = newline < 0 ? text.length : newline - Number(text[newline - 1] === '\r')
  return text.slice(start + 4, end).split('\t')[0]!
}

export function patchSummary(text: string) {
  const paths = new Set<string>()
  let added = 0, removed = 0
  // Only paired --- / +++ lines are headers. Avoid building a row for every
  // line of a patch just to display its collapsed header.
  let previous = -1
  for (let i = 0; i < text.length;) {
    const newline = text.indexOf('\n', i)
    if (text[i] === '-') removed++
    else if (text[i] === '+') {
      if (previous >= 0 && text.startsWith('+++ ', i) && text.startsWith('--- ', previous)) {
        removed--
        const next = headerPath(text, i, newline)
        const file = next === '/dev/null' ? headerPath(text, previous, i - 1) : next
        paths.add(file.replace(/^[ab]\//, ''))
      } else added++
    }
    if (newline < 0) break
    previous = i
    i = newline + 1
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
    if (i + 1 === chunks.length) return start
    if (!chunk.endsWith('\n')) next = undefined
    else {
      // Most chunks contain only context, additions and deletions. Advance
      // the gutters without materializing rows. Metadata, paired headers
      // and unprefixed lines still use the full parser.
      let before = 0, after = 0
      let at = 0
      while (at < chunk.length) {
        const sign = chunk[at]
        if (sign !== ' ' && sign !== '+' && sign !== '-') break
        if (chunk.startsWith('--- ', at)) break
        if (sign !== '+') before++
        if (sign !== '-') after++
        at = chunk.indexOf('\n', at) + 1
      }
      next = at < chunk.length ? patchLines(chunk, start).cursor
        : start && { before: start.before + before, after: start.after + after }
    }
    return start
  })
}
