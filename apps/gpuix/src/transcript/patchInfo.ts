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

export function patchOffsets(chunks: string[]) {
  let next: HunkCursor | undefined
  return chunks.map((chunk, i) => {
    const start = next
    if (i + 1 < chunks.length) next = chunk.endsWith('\n') ? patchLines(chunk, start).cursor : undefined
    return start
  })
}
