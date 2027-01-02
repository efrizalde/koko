// Turning a file selection into whole lines with a range (#411): the editor
// reports character offsets, the read-only preview reports selected text.
// Both quote the whole lines touched, so the range names exactly the excerpt.
import { lineOf } from './codeEditing.ts'

export interface LineSelection {
  startLine: number
  endLine: number
  text: string
}

/** The whole lines an editor selection (`start..end` offsets) touches. A selection ending at a line start leaves that line out. */
export function editorLineSelection(text: string, start: number, end: number): LineSelection | null {
  if (end <= start) return null
  const from = text.lastIndexOf('\n', start - 1) + 1
  const endAt = end > start && text[end - 1] === '\n' ? end - 1 : end
  const lineEnd = text.indexOf('\n', Math.max(endAt - 1, from))
  const to = lineEnd < 0 ? text.length : lineEnd
  // A CRLF file's lines end in \r before the \n the offsets count; the quote carries the lines, not their endings.
  const excerpt = text.slice(from, to).replace(/\r\n/g, '\n').replace(/\r$/, '')
  if (!excerpt.trim()) return null
  return { startLine: lineOf(text, from), endLine: lineOf(text, Math.max(from, to - 1)), text: excerpt }
}

/**
 * The lines a read-only selection covers: the selected text matched against
 * the chunk it was made in (`chunkStart` is its 0-based first line), the
 * occurrence nearest `hintLine` (1-based, from the pointer) winning when the
 * same lines repeat in the chunk. Trailing whitespace is ignored, as native
 * selection drops it.
 */
export function previewLineSelection(
  content: string,
  selected: string,
  chunkStart: number,
  chunkEnd: number,
  hintLine: number,
): LineSelection | null {
  const picked = selected.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').map((line) => line.trimEnd())
  if (!picked.some((line) => line.trim())) return null
  const lines = content.split('\n')
  let best: number | null = null
  let bestDistance = Infinity
  for (let i = chunkStart; i + picked.length <= Math.min(chunkEnd, lines.length); i++) {
    if (picked.every((line, j) => lines[i + j]!.trimEnd() === line)) {
      // Distance to the occurrence's whole line range: a pointer inside it wins
      // even near its first line, as when dragging up over a repeated block.
      const distance = hintLine <= i ? i + 1 - hintLine : Math.max(0, hintLine - (i + picked.length))
      if (distance < bestDistance) { best = i; bestDistance = distance }
    }
  }
  if (best === null) return null
  return {
    startLine: best + 1,
    endLine: best + picked.length,
    text: lines.slice(best, best + picked.length).map((line) => line.replace(/\r$/, '')).join('\n'),
  }
}
