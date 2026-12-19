// Copying a whole rendered Markdown preview (#773). A long preview only keeps
// nearby sections painted, so Select All followed by copy silently copies
// just those sections. When Select All was pressed in the preview, the copy
// chord swaps the preview's painted chunk inside the native selection for
// the file's full current source, keeping any selected text outside the
// preview on either side. A selection made any other way is untouched.

/** A source line as the rendered preview's selection text reads it: markers off, spacing folded. */
function matchLine(line: string): string {
  return line
    .replace(/^\s*(?:>\s?)+/, '')
    .replace(/^\s{0,3}#{1,6}\s+/, '')
    .replace(/\s+#+\s*$/, '')
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/<[^>]+>/g, '')
    .replace(/\|/g, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * The selection with the preview's painted chunk replaced by the full source,
 * or null when the selection holds no recognisable chunk of the file. The
 * chunk is the longest run of source lines found contiguously in the
 * selection, matched on rendered text, so a heading or a bold word still
 * anchors its line. A run covering the whole file needs no swap: the native
 * copy already holds it, flavours and all.
 */
export function wholePreviewCopy(selection: string | null, source: string): string | null {
  if (!selection?.trim() || !source.trim()) return null
  const picked = selection.split('\n').map(matchLine)
  const lines = source.split('\n').map(matchLine)
  const starts = new Map<string, number[]>()
  lines.forEach((line, index) => {
    if (!line) return
    const at = starts.get(line)
    if (at) at.push(index)
    else starts.set(line, [index])
  })
  let best: { from: number; length: number; chars: number; sourceFrom: number } | null = null
  let anchored = false
  for (let from = 0; from < picked.length; from++) {
    const line = picked[from]!
    if (!line) continue
    for (const sourceFrom of starts.get(line) ?? []) {
      anchored = true
      let length = 0
      let chars = 0
      while (
        from + length < picked.length &&
        sourceFrom + length < lines.length &&
        picked[from + length] === lines[sourceFrom + length]
      ) {
        chars += picked[from + length]!.length
        length++
      }
      if (!best || chars > best.chars || (chars === best.chars && length > best.length)) {
        best = { from, length, chars, sourceFrom }
      }
    }
  }
  if (!anchored) return null
  // A short match is a word or a line the reader picked, not the painted
  // chunk of a Select All. The armed caller only reaches here after Select
  // All in the preview, so an anchored but unplaceable chunk still copies
  // the whole file rather than a silent part of it.
  if (!best || best.chars < 32) return source
  const covered = lines.slice(best.sourceFrom, best.sourceFrom + best.length).filter(Boolean).length
  const whole = lines.filter(Boolean).length
  const outside = [...picked.slice(0, best.from), ...picked.slice(best.from + best.length)].some(Boolean)
  if (covered >= whole && !outside) return null
  const before = selection.split('\n').slice(0, best.from).join('\n').trimEnd()
  const after = selection.split('\n').slice(best.from + best.length).join('\n').trimStart()
  return [before, source.trimEnd(), after].filter(Boolean).join('\n\n')
}

// The preview Select All was pressed in, if any. The source is read at copy
// time, so unsaved buffer edits ride along. Arming survives the copy itself
// (copying twice copies the same whole file) and ends when the selection
// collapses, a new selection starts in the preview, or Escape is pressed.
let armed: { source: () => string } | null = null

export function armPreviewSelectAll(source: () => string) {
  armed = { source }
}

export function disarmPreviewSelectAll() {
  armed = null
}

/** The whole-file copy for an armed Select All, or null to let the native copy run. */
export function armedPreviewCopy(selection: string | null): string | null {
  return armed ? wholePreviewCopy(selection, armed.source()) : null
}
