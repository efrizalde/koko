// A text selection inside an assistant message, waiting for its Quote
// toolbar. The row where the selection ended records it (text, source
// message, pointer place); the transcript draws the toolbar; choosing Quote
// hands the text to that thread's composer as a citation chip
// (`composer/quotes.ts`). Collapsing the selection clears it (the window's
// selection-change event, wired in `main.tsx`).
import { useSyncExternalStore } from 'react'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'

export interface QuoteSelection {
  threadId: ThreadId
  /** The message the selection ended in. */
  seq: number
  text: string
  x: number
  y: number
}

let current: QuoteSelection | null = null
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }

export function setQuoteSelection(selection: QuoteSelection) {
  current = selection
  emit()
}

export function clearQuoteSelection() {
  if (!current) return
  current = null
  emit()
}

/** The pending selection, whichever thread it belongs to (the stray-typing guard, #255). */
export const getQuoteSelection = (): QuoteSelection | null => current

/** The pending selection for `threadId`'s transcript, if any. */
export function useQuoteSelection(threadId: ThreadId | null | undefined): QuoteSelection | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => (current && current.threadId === threadId ? current : null),
  )
}

/** A mouse-up inside quotable prose: record the selection it ended, if there is one. */
export function noteQuoteMouseUp(
  renderer: { getSelectedText?: () => string | null },
  event: { x?: number; y?: number; button?: number },
  source: { threadId: ThreadId; seq: number },
) {
  if (event.button !== undefined && event.button !== 0) return
  const text = renderer.getSelectedText?.() ?? null
  if (!text || !text.trim()) return
  setQuoteSelection({ threadId: source.threadId, seq: source.seq, text, x: event.x ?? 0, y: event.y ?? 0 })
}
