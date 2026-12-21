import { textEdit } from '../notes/rich-text.ts'
import { FONTS, chipPad } from '../platform/fonts.ts'
import { fencedCodeRanges } from '../../../../packages/koko-client/src/composerTokens.ts'
/** `icon` is the glyph the chip leads with: its room is the spaces before the label (`ICON_PAD`), under the native icon. */
export interface TokenReference { token: string; label: string; icon?: string }
/** The composer's text size and the chip icon's size: the pad is sized from them. */
export const CHIP_FONT_SIZE = 14, CHIP_ICON_SIZE = 13.3
/** What a chip reserves for its icon (`chipPad`): `ui` says whether its first two spaces take the UI font or the code font. */
export const CHIP_PAD = chipPad(FONTS, CHIP_FONT_SIZE, CHIP_ICON_SIZE)
export const ICON_PAD = CHIP_PAD.text
/** A chip label struck through, for a reference whose target is gone: the native
 * decoration style has no strikethrough, so each character carries the combining
 * long stroke overlay. The token itself is untouched, so the draft still sends
 * the reference and the daemon decides what it contributes. */
export function struckLabel(label: string): string {
  return [...label].map(char => char === ' ' ? char : char + '\u0336').join('')
}
export interface TokenSpan { sourceStart: number; sourceEnd: number; start: number; end: number; token: string }
export interface TokenText { source: string; text: string; spans: TokenSpan[] }
const BOUNDARY_BEFORE = /\s|[([{"'“‘]/
const BOUNDARY_AFTER = /\s|[.,!?;:)\]}"'”’]/
// One keystroke projects the same text more than once: the editor on change, then the composer
// checking which attachment chips stand. References are treated as immutable (the editor's own
// projection cache already keys on their identity), so the last projection per references array
// is reused instead of rescanning the draft. Callers only read the result.
const lastProjection = new WeakMap<readonly TokenReference[], { source: string; doc: TokenText }>()
export function tokenText(source: string, references: readonly TokenReference[]): TokenText {
  if (references.length === 0) return { source, text: source, spans: [] }
  const cached = lastProjection.get(references)
  if (cached && cached.source === source) return cached.doc
  const doc = projectTokenText(source, references)
  lastProjection.set(references, { source, doc })
  return doc
}
function projectTokenText(source: string, references: readonly TokenReference[]): TokenText {
  const valid = references.length === 1 && references[0]!.token && references[0]!.label
    ? references
    : references.filter(r => r.token && r.label).sort((a, b) => b.token.length - a.token.length)
  const result: TokenText = { source, text: '', spans: [] }
  if (!valid.length) { result.text = source; return result }
  // Code is literal: no chip is painted inside a fenced block, matching what sending produces.
  const fences = fencedCodeRanges(source)
  // With a few chips, search for complete tokens to skip unmatched @ signs.
  // Larger lists share a cursor per initial character to bound full-text scans.
  const needles = [...new Set(valid.map(ref => valid.length <= 4 ? ref.token : ref.token[0]!))]
  const cursors = needles.map(needle => source.indexOf(needle))
  let fenceIndex = 0
  let plainStart = 0
  let from = 0
  while (from < source.length) {
    let at = -1
    for (let i = 0; i < cursors.length; i++) {
      const pos = cursors[i]!
      if (pos >= 0 && (at < 0 || pos < at)) at = pos
    }
    if (at < 0) break
    while (fenceIndex < fences.length && fences[fenceIndex]!.end <= at) fenceIndex++
    const fence = fences[fenceIndex]
    let matched: TokenReference | undefined
    if (fence && at >= fence.start) from = fence.end
    else if (at > 0 && !BOUNDARY_BEFORE.test(source[at - 1]!)) from = at + 1
    else {
      for (const candidate of valid) {
        const end = at + candidate.token.length
        if (!source.startsWith(candidate.token, at) || (end < source.length && !BOUNDARY_AFTER.test(source[end]!))) continue
        if (fence && end > fence.start) continue
        matched = candidate
        break
      }
      if (!matched) from = at + 1
    }
    if (matched) {
      result.text += source.slice(plainStart, at)
      const start = result.text.length
      result.text += (matched.icon ? ICON_PAD : '') + matched.label
      result.spans.push({ sourceStart: at, sourceEnd: at + matched.token.length, start, end: result.text.length, token: matched.token })
      from = at + matched.token.length
      plainStart = from
    }
    // Advance only cursors at or behind the new scan start. Each cursor moves forward from
    // where it already stood, so the repeated-character case stays linear.
    for (let i = 0; i < cursors.length; i++) {
      if (cursors[i]! >= 0 && cursors[i]! < from) cursors[i] = source.indexOf(needles[i]!, from)
    }
  }
  result.text += source.slice(plainStart)
  return result
}
export function tokenSourceOffset(doc: TokenText, offset: number, end = false): number {
  let delta = 0
  for (const span of doc.spans) {
    if (offset <= span.start) break
    if (offset < span.end) return end ? span.sourceEnd : span.sourceStart
    delta += (span.sourceEnd - span.sourceStart) - (span.end - span.start)
  }
  return Math.min(doc.source.length, offset + delta)
}
export function tokenDisplayOffset(doc: TokenText, offset: number, end = false): number {
  let delta = 0
  for (const span of doc.spans) {
    if (offset <= span.sourceStart) break
    if (offset < span.sourceEnd) return end ? span.end : span.start
    delta += (span.end - span.start) - (span.sourceEnd - span.sourceStart)
  }
  return Math.min(doc.text.length, offset + delta)
}
const HIGH_SURROGATE = /[\uD800-\uDBFF]/
export function editTokenText(doc: TokenText, displayed: string): { value: string; caret: number } {
  // Ordinary typing at the end of a long draft with a chip present: diff from the known end
  // instead of scanning the whole displayed text twice on every keystroke.
  if (displayed.length > doc.text.length && displayed.startsWith(doc.text) && !HIGH_SURROGATE.test(doc.text[doc.text.length - 1] ?? '')) {
    const inserted = displayed.slice(doc.text.length)
    const at = tokenSourceOffset(doc, doc.text.length, true)
    return { value: doc.source.slice(0, at) + inserted + doc.source.slice(at), caret: at + inserted.length }
  }
  if (displayed.length < doc.text.length && doc.text.startsWith(displayed) && !HIGH_SURROGATE.test(displayed[displayed.length - 1] ?? '')) {
    const at = tokenSourceOffset(doc, displayed.length)
    const end = tokenSourceOffset(doc, doc.text.length, true)
    return { value: doc.source.slice(0, at) + doc.source.slice(end), caret: at }
  }
  const edit = textEdit(doc.text, displayed)
  const start = tokenSourceOffset(doc, edit.start), end = tokenSourceOffset(doc, edit.end, true)
  return { value: doc.source.slice(0, start) + edit.text + doc.source.slice(end), caret: start + edit.text.length }
}
/**
 * A minimal display edit (`textEdit`) widened to whole chips. Chips are atomic native runs, and the common prefix of two chip
 * labels is often their shared icon room, so the bare diff can start (or end) inside a chip that the edit really removes or
 * replaces; the native input then treats the half-covered run unpredictably (removing a chip took its neighbours with it).
 * The widened range replaces the same text with the same result.
 */
export function snapToChips(previous: TokenText, next: TokenText, edit: { start: number; end: number; text: string }): { start: number; end: number; text: string } {
  let { start, end } = edit
  const delta = previous.text.length - next.text.length
  // Widening one edge to a chip of one document can land it inside a chip of the other, so both edges are widened until
  // neither moves (spans only grow the range, so this ends).
  for (let moved = true; moved;) {
    moved = false
    // The prefix is shared, so a chip of either document that straddles `start` starts the range earlier.
    for (const span of [...previous.spans, ...next.spans]) if (span.start < start && start < span.end) { start = span.start; moved = true }
    // The suffix is shared too, but `next` counts from its own end.
    for (const span of previous.spans) if (span.start < end && end < span.end) { end = span.end; moved = true }
    for (const span of next.spans) if (span.start < end - delta && end - delta < span.end) { end = span.end + delta; moved = true }
  }
  return { start, end, text: previous.text.slice(start, edit.start) + edit.text + previous.text.slice(edit.end, end) }
}
