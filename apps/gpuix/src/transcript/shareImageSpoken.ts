// What a screen reader hears in the Share as image dialog
// (`ShareImageDialog.tsx`). Preparing, the ready pages, the page count,
// the Copied swap, and the failure line land as plain labels, and Save
// only swaps its button to a busy state, so each speaks here. The copied
// page is pinned at press, so paging on cannot rename what was copied.
// A failed copy or save keeps its error toast, and the ready line
// returning beside it names the image still on screen.
export type ShareImageState =
  | { state: 'preparing' }
  | { state: 'failed'; error: string }
  | { state: 'ready'; pages: number; page: number }
  | { state: 'copied'; pages: number; page: number }
  | { state: 'saving'; pages: number }

export function shareImageSpoken(input: ShareImageState): string {
  if (input.state === 'preparing') return 'Preparing image.'
  if (input.state === 'failed') {
    const error = input.error.trim()
    return /[.!?]$/.test(error) ? error : `${error}.`
  }
  if (input.state === 'saving') return input.pages > 1 ? `Saving ${input.pages} images.` : 'Saving image.'
  if (input.state === 'copied') return input.pages > 1 ? `Page ${input.page} of ${input.pages} copied.` : 'Image copied.'
  return input.pages > 1 ? `Image ready. ${input.pages} pages. Page ${input.page} of ${input.pages} shown.` : 'Image ready.'
}
