// What a screen reader hears for the thread note (`ThreadNote.tsx`).
// Saving only disabled the editor and changed the button words, success
// removed the Save button, and load or save failures landed as a plain
// label, so each speaks here. The failure line speaks word for word
// from the same value the section renders.
export function threadNoteSpoken(input: {
  error: string
  busy: boolean
  saved: boolean
}): string {
  const line = input.error.trim()
    ? input.error.trim()
    : input.busy
      ? 'Saving the note.'
      : input.saved
        ? 'Note saved.'
        : ''
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
