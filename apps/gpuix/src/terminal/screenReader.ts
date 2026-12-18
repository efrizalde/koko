// Screen-reader exposure for the terminal grid. The drawn rows are styled
// runs a reader cannot navigate, so the visible lines are mirrored as plain
// text (one element per line, in order, prompt line included) and new
// completed lines are announced through a polite live region. Announcements
// are watermarked by line id and coalesced by the caller, so bulk output
// announces its tail once instead of flooding, and scrolling back or
// resizing only changes the mirror, never re-announces old lines.
import { cellText, type Line } from './vt.ts'

/** One grid row as readable text: unwritten cells are spaces, trailing space trimmed. */
export function terminalLineText(line: Line): string {
  return line.chars.map(cellText).join('').replace(/\s+$/, '')
}

/** The visible rows as readable lines, trailing blank rows dropped. */
export function visibleTerminalLines(lines: readonly Line[]): { id: number; text: string }[] {
  const visible = lines.map(line => ({ id: line.id, text: terminalLineText(line) }))
  while (visible.length && !visible[visible.length - 1]!.text) visible.pop()
  return visible
}

/**
 * Lines completed since `watermark` (a line id): rows above the cursor row
 * the reader has not been told about. The returned watermark advances past
 * every completed row, empty ones included, so nothing announces twice.
 * The cursor row itself is the prompt being typed and never announces.
 */
export function newCompletedLines(
  lines: readonly Line[],
  cursorIndex: number,
  watermark: number,
): { texts: string[]; watermark: number } {
  const texts: string[] = []
  let next = watermark
  for (let index = 0; index < Math.min(cursorIndex, lines.length); index++) {
    const line = lines[index]!
    if (line.id <= watermark) continue
    next = Math.max(next, line.id)
    const text = terminalLineText(line)
    if (text.trim()) texts.push(text)
  }
  return { texts, watermark: next }
}

/** What the live region says for a batch of new lines: the tail, capped. */
export function announcementText(texts: readonly string[]): string {
  const tail = texts.slice(-3).join('\n')
  return tail.length > 600 ? tail.slice(-600) : tail
}
