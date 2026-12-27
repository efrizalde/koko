// Where an image from the preview goes (#1662): the composer of the pane the preview was opened in. A thread's
// own composer when that pane shows a chat, else the pane's new chat composer. Never sent from here: it joins
// the draft as if pasted, for the person to review, and the original image is never changed.
import type { ClipboardImage } from './clipboard.ts'

export interface ImageTaker {
  /** Adds the image to the draft, as a paste would (budget, duplicate check, upload, `@image` chip). */
  add: (image: ClipboardImage) => void
  /** Focuses the composer's field, once the preview has closed. */
  focus: () => void
}

/** Only chat composers take images from the preview: not question, task, or subagent ones under other keys. */
const CHAT_DRAFT = /^(thread|project|coordinator):/
const takers = new Map<string, ImageTaker>()
const keyOf = (paneId: string, draftKey: string) => `${paneId}\u0000${draftKey}`

/** A mounted composer that can take an image; returns its unregister. */
export function onComposerImage(paneId: string, draftKey: string, taker: ImageTaker): () => void {
  if (!CHAT_DRAFT.test(draftKey)) return () => {}
  const key = keyOf(paneId, draftKey)
  takers.set(key, taker)
  return () => { if (takers.get(key) === taker) takers.delete(key) }
}

/** The composer an image from a preview in `paneId` goes to, or null when that pane shows none. */
export function imageTaker(paneId: string, selectedId: string | null | undefined): ImageTaker | null {
  if (selectedId) return takers.get(keyOf(paneId, `thread:${selectedId}`)) ?? null
  const prefix = keyOf(paneId, '')
  for (const [key, taker] of takers) if (key.startsWith(prefix) && !key.startsWith(`${prefix}thread:`)) return taker
  return null
}
