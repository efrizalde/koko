// Double-clicking inline code selects the whole snippet (#1622): the native
// markdown node selects one word, so the message row expands that word to
// the code span it sits in. The expansion is keyed on the painted run the
// native selection reports (`getTextSelection`): a span counts only when its
// rendered text occurs exactly once in that run and contains the selected
// word, so prose that repeats a snippet's words, a snippet written twice,
// and a drag selection all keep the selection they already have.
import type { TextSelectionRange } from '../native/api.ts'

/** Inline code spans in a message source, as they render. Fenced and indented code stay out. */
export function inlineCodeSpans(source: string): string[] {
  if (!source.includes('`')) return []
  const spans: string[] = []
  let fence = ''
  let indented = false
  let afterBlank = true
  for (const rawLine of source.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = ''
      afterBlank = false
      continue
    }
    if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      fence = marker[1]!
      indented = false
      afterBlank = false
      continue
    }
    if (/^(?: {4}|\t)/.test(line) && (afterBlank || indented)) {
      indented = true
      afterBlank = false
      continue
    }
    indented = false
    afterBlank = line.trim() === ''
    scanLine(line, spans)
  }
  return spans
}

function scanLine(line: string, spans: string[]) {
  let i = 0
  while (i < line.length) {
    if (line[i] === '\\') { i += 2; continue }
    if (line[i] !== '`') { i++; continue }
    let ticks = 0
    while (line[i + ticks] === '`') ticks++
    // The closer is a later run of exactly the same length.
    let close = -1
    for (let j = i + ticks; j < line.length;) {
      if (line[j] !== '`') { j++; continue }
      let run = 0
      while (line[j + run] === '`') run++
      if (run === ticks) { close = j; break }
      j += run
    }
    if (close < 0) { i += ticks; continue }
    const content = line.slice(i + ticks, close).replace(/\n/g, ' ')
    // CommonMark: one space comes off each end when both ends have one and
    // the span is not all spaces, so the rendered text is what copy needs.
    const rendered = content.length > 1 && content.startsWith(' ') && content.endsWith(' ') && content.trim()
      ? content.slice(1, -1)
      : content
    if (rendered.trim()) spans.push(rendered)
    i = close + ticks
  }
}

/**
 * The whole snippet around a double-clicked word, as a range in the same
 * painted run, or null when the word is not plainly inside one snippet.
 */
export function inlineCodeExpansion(
  range: TextSelectionRange,
  source: string,
): { start: number; end: number; text: string } | null {
  const selected = range.text.slice(range.start, range.end)
  if (!selected.trim()) return null
  const found = new Map<string, { start: number; end: number; text: string }>()
  for (const span of inlineCodeSpans(source)) {
    if (span.length <= selected.length) continue
    const at = range.text.indexOf(span)
    if (at < 0 || range.text.indexOf(span, at + 1) >= 0) continue
    if (at <= range.start && range.end <= at + span.length) {
      found.set(`${at}:${at + span.length}`, { start: at, end: at + span.length, text: span })
    }
  }
  return found.size === 1 ? [...found.values()][0]! : null
}
