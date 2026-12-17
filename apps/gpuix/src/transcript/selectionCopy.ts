/**
 * A selection that ends at a block boundary (a triple-clicked paragraph) can carry the start of
 * the following block from the native selection text: its heading marker, callout marker, or an
 * empty details opener, with none of that block's own text. Strip trailing lines that hold only
 * such a marker, keyed on the selected content rather than the block kind, so a selection that
 * genuinely spans blocks keeps every covered block and a whole-message copy is untouched.
 */
const MARKER_ONLY = /^(?:#{1,6}|>{1,3}(?:\s*\[![^\]]*\])?|(?:<\/?(?:details|summary)>)+|(?:-{3,}|\*{3,}|_{3,})|(?:[-*+]|\d+[.)]))\s*$/

export function cleanSelectionCopy(text: string): string {
  const lines = text.split('\n')
  let end = lines.length
  // Drop trailing blank lines first, then any marker-only lines they separated from the text.
  while (end > 0 && lines[end - 1]!.trim() === '') end--
  let stripped = false
  while (end > 1 && MARKER_ONLY.test(lines[end - 1]!.trim())) {
    end--
    stripped = true
    while (end > 0 && lines[end - 1]!.trim() === '') end--
  }
  if (!stripped) return text
  return lines.slice(0, end).join('\n')
}
