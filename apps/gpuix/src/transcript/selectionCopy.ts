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

/**
 * The cleaned text when a native selection carries a following block's marker, else null:
 * callers that would otherwise let the native copy run (a Markdown preview selection, which
 * records no quote selection) copy this instead and consume the chord only then, so an
 * ordinary selection keeps the native copy and its flavors untouched.
 */
export function cleanedBoundaryCopy(text: string | null): string | null {
  if (!text) return null
  const cleaned = cleanSelectionCopy(text)
  return cleaned !== text && cleaned.trim() ? cleaned : null
}
