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
 * Gaps between excerpts are meaningful. Never infer the missing side. */
export function numberedToolRows(text: string) {
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/)
  const rows = []
  // Additions use new-file coordinates. They cannot advance the old-file cursor.
  let previousOld: number | undefined
  for (const line of lines) {
    if (line.startsWith('diff ')) {
      previousOld = undefined
      rows.push({ kind: 'hunk' as const, text: line, lineNumber: null, gap: false })
      continue
    }
    const match = /^([ +-])(\d+)\|/.exec(line)
    if (!match) return null
    const sign = match[1]!
    const n = Number(match[2])
    const kind: 'add' | 'del' | 'plain' = sign === '+' ? 'add' : sign === '-' ? 'del' : 'plain'
    const gap = sign !== '+' && previousOld !== undefined && n > previousOld + 1
    if (sign !== '+') previousOld = n
    rows.push({ kind, text: line.slice(match[0].length), lineNumber: n, gap })
  }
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
