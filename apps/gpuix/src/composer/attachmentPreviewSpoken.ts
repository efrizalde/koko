// What a screen reader hears in the attachment text preview dialog
// (`AttachmentTextPreview.tsx`). The settled states land as plain labels
// under the file name, so each speaks here by name. Loading stays silent:
// the Working row carries its own status label. A failed copy stays silent
// here too, its problem toast is the single spoken source, and the ready
// or copied line standing beside it names the preview still on screen.
export type AttachmentPreviewState =
  | { state: 'loading' }
  | { state: 'ready'; name: string; note: string }
  | { state: 'binary'; name: string }
  | { state: 'failed'; name: string }
  | { state: 'copied'; name: string }

export function attachmentPreviewSpoken(input: AttachmentPreviewState): string {
  if (input.state === 'loading') return ''
  if (input.state === 'ready') return `Preview of ${input.name} ready. ${input.note}${input.note.endsWith('.') ? '' : '.'}`
  if (input.state === 'binary') return `${input.name} doesn't look like text, so it can't preview.`
  if (input.state === 'failed') return `Couldn't load the preview of ${input.name}.`
  return `Preview text of ${input.name} copied.`
}
