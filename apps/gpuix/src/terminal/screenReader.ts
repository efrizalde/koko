// Screen-reader exposure for the terminal grid. The drawn rows are styled
// runs a reader cannot navigate, so the visible lines are mirrored as plain
// text (one element per line, in order, prompt line included) and new
// completed lines are announced through a polite live region. Announcements
// are watermarked by line id and coalesced by the caller, so bulk output
// announces its tail once instead of flooding, and scrolling back or
// resizing only changes the mirror, never re-announces old lines. The line
// being typed is exposed with its caret offset for reading on demand, and a
// history recall is announced once the shell has redrawn it. Concealed
// cells (SGR 8, as a password prompt draws) read as blank everywhere here,
// never as their characters.
import { cellText, type Line, type Pen } from './vt.ts'

/** One cell as readable text: unwritten and concealed cells are spaces. */
function readableCell(line: Line, column: number, pens: readonly Pen[]): string {
  return pens[line.styles[column] ?? 0]?.hidden ? ' ' : cellText(line.chars[column])
}

/** One grid row as readable text, trailing space trimmed. */
export function terminalLineText(line: Line, pens: readonly Pen[]): string {
  return line.chars.map((_, column) => readableCell(line, column, pens)).join('').replace(/\s+$/, '')
}

/** The visible rows as readable lines, trailing blank rows dropped. A
 * finished command's row names its exit code, the label for its gutter mark. */
export function visibleTerminalLines(lines: readonly Line[], pens: readonly Pen[]): { id: number; text: string }[] {
  const visible = lines.map(line => ({ id: line.id, text: terminalLineText(line, pens) + (line.exitCode === undefined ? '' : ` (exit code ${line.exitCode})`) }))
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
  pens: readonly Pen[],
): { texts: string[]; watermark: number } {
  const texts: string[] = []
  let next = watermark
  for (let index = 0; index < Math.min(cursorIndex, lines.length); index++) {
    const line = lines[index]!
    if (line.id <= watermark) continue
    next = Math.max(next, line.id)
    const text = terminalLineText(line, pens)
    if (text.trim()) texts.push(text)
  }
  return { texts, watermark: next }
}

/** What the live region says for a batch of new lines: the tail, capped. */
export function announcementText(texts: readonly string[]): string {
  const tail = texts.slice(-3).join('\n')
  return tail.length > 600 ? tail.slice(-600) : tail
}

/**
 * What a screen reader hears from the scrollback search counter, the same
 * words the counter shows. No query yet stays silent, so opening search
 * does not announce a match that was never looked for.
 */
export function terminalSearchSpoken(query: string, match: number): string {
  if (!query) return ''
  return match < 0 ? 'No match.' : `Line ${match + 1}.`
}

export interface CaretLine { text: string; /** Characters before the caret in `text`'s line, prompt included. */ offset: number }

/**
 * The logical line the caret sits in, soft-wrapped rows joined, with the
 * caret offset in characters. Readable on demand while typing; exposing it
 * never announces, so ordinary typing stays quiet.
 */
export function caretLine(lines: readonly Line[], cursorIndex: number, cursorColumn: number, pens: readonly Pen[]): CaretLine {
  if (!lines.length) return { text: '', offset: 0 }
  const row = Math.max(0, Math.min(cursorIndex, lines.length - 1))
  let start = row
  while (start > 0 && lines[start]!.wrapped) start--
  let end = row
  while (end + 1 < lines.length && lines[end + 1]!.wrapped) end++
  let text = '', offset = 0
  for (let index = start; index <= end; index++) {
    const line = lines[index]!
    // A wrapped row is full width: its trailing blanks are part of the line.
    const width = Math.max(line.chars.length, index === row ? cursorColumn : 0)
    for (let column = 0; column < width; column++) {
      const cell = readableCell(line, column, pens)
      text += cell
      if (index < row || (index === row && column < cursorColumn)) offset += [...cell].length
    }
  }
  return { text: text.replace(/\s+$/, ''), offset }
}

/**
 * What to announce after Up or Down recalls a command: the redrawn line,
 * once, and only when the recall actually changed the line or the caret.
 * An unchanged redraw (no older history, a stray prompt repaint) and
 * ordinary typing after a recall that never landed stay silent.
 */
export function recalledAnnouncement(before: CaretLine, after: CaretLine): string | null {
  return after.text !== before.text || after.offset !== before.offset ? after.text : null
}
