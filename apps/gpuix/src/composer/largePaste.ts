// Very large pastes become a text-file attachment instead of inline text: a
// long log in the draft makes editing unwieldy and can pass message or
// provider limits unnoticed. The scan reads the same insert the secret
// catcher reads (`insertedRange`), so every paste source (⌘V, the menu, a
// drop) behaves the same. Conversion is never silent: the composer shows a
// notice naming the size, with an inline undo that puts the text back.

/** Pastes at or above this many UTF-8 bytes attach as a file. */
export const LARGE_PASTE_BYTES = 32 * 1024

export interface LargePaste {
  /** Where the pasted text sits in the new draft, for the inline undo. */
  start: number
  end: number
  text: string
  bytes: number
}

const encoder = new TextEncoder()

/** The insert from `previous` to `next` when it is a large paste, else null. Typing and small pastes never convert. */
export function scanLargePaste(previous: string, next: string): LargePaste | null {
  let start = 0
  const max = Math.min(previous.length, next.length)
  while (start < max && previous[start] === next[start]) start++
  let tail = 0
  while (tail < max - start && previous[previous.length - 1 - tail] === next[next.length - 1 - tail]) tail++
  const end = next.length - tail
  if (end <= start) return null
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
