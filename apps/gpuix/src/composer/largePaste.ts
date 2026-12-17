// Long pastes become a text-file attachment instead of inline text: a long
// log in the draft makes editing unwieldy and can pass message or provider
// limits unnoticed. The scan reads the same insert the secret catcher reads
// (`insertedRange`), so every paste source (⌘V, the menu, a drop) behaves the
// same. Conversion is never silent: the paste is replaced by an inline
// `@pastedN` chip at the caret, shown in the composer and sent message, with a
// notice offering an inline undo and a preview dialog.

/** Pastes at or above this many UTF-8 bytes attach as a file. */
export const LARGE_PASTE_BYTES = 4 * 1024

export interface LargePaste {
  /** Where the pasted text sits in the new draft, for the inline undo. */
  start: number
  end: number
  text: string
  bytes: number
}

const encoder = new TextEncoder()

export function scanLargePaste(next: string, range: { start: number; end: number } | null): LargePaste | null {
  if (!range) return null
  const { start, end } = range
  // Each UTF-16 code unit encodes to at most 4 UTF-8 bytes, so short inserts can never hit LARGE_PASTE_BYTES.
  if ((end - start) * 4 < LARGE_PASTE_BYTES) return null
  const text = next.slice(start, end)
  const bytes = encoder.encode(text).length
  return bytes >= LARGE_PASTE_BYTES ? { start, end, text, bytes } : null
}

/** The draft with the paste taken back out: what stays inline when the paste attaches as a file. */
export function withoutPaste(next: string, paste: LargePaste): string {
  return next.slice(0, paste.start) + next.slice(paste.end)
}

/** The draft with the paste put back inline at its original place (clamped to the current text). */
export function withPasteInline(current: string, paste: LargePaste): string {
  const at = Math.min(paste.start, current.length)
  return current.slice(0, at) + paste.text + current.slice(at)
}

/** The inline piece written over a converted paste, with its place for the undo. */
export interface PasteTokenEdit {
  at: number
  replacement: string
  token: string
}

/**
 * The draft with the pasted range replaced by its inline token chip. Boundary
 * spaces keep the token visible when it lands beside prose; the caret sits
 * right after the token.
 */
export function withPasteToken(next: string, paste: LargePaste, token: string): { text: string; edit: PasteTokenEdit } {
  const before = next.slice(0, paste.start), after = next.slice(paste.end)
  const lead = before && !/[\s([{"'“‘]/.test(before[before.length - 1]!) ? ' ' : ''
  // A trailing space, as a picked chip has (an existing one is taken over): the caret stays
  // after it and `@pastedN` never reads as an open `@` query over the composer.
  const trail = /^\s/.test(after) ? '' : ' '
  const replacement = `${lead}${token}${trail}`
  return { text: `${before}${replacement}${after}`, edit: { at: before.length, replacement, token } }
}

/** The draft with the token chip taken back out and the pasted text restored in its place. */
export function restorePastedText(current: string, paste: LargePaste, edit: PasteTokenEdit): string {
  const at = Math.min(Math.max(edit.at, 0), current.length)
  if (current.slice(at, at + edit.replacement.length) === edit.replacement) {
    return current.slice(0, at) + paste.text + current.slice(at + edit.replacement.length)
  }
  // Edited around meanwhile: put the text where the token still stands, else at the original paste place.
  const found = current.indexOf(edit.token, Math.max(0, at - edit.replacement.length))
  if (found >= 0) return current.slice(0, found) + paste.text + current.slice(found + edit.token.length)
  return withPasteInline(current, paste)
}

/** `pasted-text.txt`, then `pasted-text-2.txt`…: a name no current attachment already uses. */
export function pastedTextName(existing: Iterable<string>): string {
  const taken = new Set([...existing].map((name) => name.toLowerCase()))
  if (!taken.has('pasted-text.txt')) return 'pasted-text.txt'
  for (let n = 2; ; n++) {
    const name = `pasted-text-${n}.txt`
    if (!taken.has(name)) return name
  }
}

/** The notice's preview: the first lines, each clipped, so a log reads as itself without flooding the strip. */
export function pastePreview(text: string, lines = 2, width = 72): string {
  return text.split('\n').slice(0, lines).map((line) => line.length > width ? `${line.slice(0, width - 1)}…` : line).join(' ⏎ ')
}
