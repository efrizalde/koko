// A text selection inside a message (the assistant's reply or the user's own
// prompt, #290), waiting for its selection toolbar. The row where the
// selection ended records it (text, source message, pane, pointer place);
// that pane's transcript draws the toolbar; the actions live in
// `selectionActions.ts`. Collapsing the selection clears it (the window's
// selection-change event, wired in `main.tsx`).
//
// The right-click message menu shares this store: the press captures the
// selection before the platform can replace it with the word under the
// pointer, and the menu's Copy takes that captured text (or the whole
// message source when nothing was selected).
import { useSyncExternalStore } from 'react'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'
import type { QuoteRole } from '../composer/quotes.ts'

export interface QuoteSelection {
  /** The pane the selection was made in; quoting focuses that pane's composer. */
  paneId: string
  threadId: ThreadId
  /** The message the selection ended in. */
  seq: number
  role: QuoteRole
  text: string
  x: number
  y: number
}

/** Where a selection came from, as the row that ended it knows. */
export interface SelectionSource {
  paneId: string
  threadId: ThreadId
  seq: number
  role: QuoteRole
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

/** The pending selection, whichever pane it belongs to (the stray-typing guard, #255). */
export const getQuoteSelection = (): QuoteSelection | null => current

/** The pending selection for one pane's transcript, if any. */
export function useQuoteSelection(paneId: string, threadId: ThreadId | null | undefined): QuoteSelection | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => (current && current.paneId === paneId && current.threadId === threadId ? current : null),
  )
}

/** A mouse-up inside quotable prose: record the selection it ended, if there is one. */
export function noteQuoteMouseUp(
  renderer: { getSelectedText?: () => string | null },
  event: { x?: number; y?: number; button?: number },
  source: SelectionSource,
) {
  if (event.button !== undefined && event.button !== 0) return
  const text = renderer.getSelectedText?.() ?? null
  if (!text || !text.trim()) return
  setQuoteSelection({ ...source, text, x: event.x ?? 0, y: event.y ?? 0 })
}

// ---- the right-click message menu ----

export interface MessageMenuState {
  paneId: string
  threadId: ThreadId
  seq: number
  role: QuoteRole
  /** The whole message source: Copy's fallback when nothing is selected. */
  sourceText: string
  /** The selection as it stood on mouse-down, before the platform could replace it. */
  selection: string | null
  x: number
  y: number
}

let menu: MessageMenuState | null = null
const menuListeners = new Set<() => void>()
const emitMenu = () => { for (const listener of [...menuListeners]) listener() }

export function openMessageMenu(state: MessageMenuState) {
  menu = state
  emitMenu()
}

export function closeMessageMenu() {
  if (!menu) return
  menu = null
  emitMenu()
}

export const getMessageMenu = (): MessageMenuState | null => menu

/** The open message menu for one pane's transcript, if any. */
export function useMessageMenu(paneId: string, threadId: ThreadId | null | undefined): MessageMenuState | null {
  return useSyncExternalStore(
    (listener) => { menuListeners.add(listener); return () => { menuListeners.delete(listener) } },
    () => (menu && menu.paneId === paneId && menu.threadId === threadId ? menu : null),
  )
}

/**
 * The handlers a message body spreads to offer the right-click menu: the
 * press reads the selection first (the platform replaces it with the word
 * under the pointer on right-click), the aux click opens the menu with the
 * captured text. Streaming replies and images never spread these: a reply
 * still arriving has no settled source to copy, and images keep the native
 * menu.
 */
export function messageMenuHandlers(
  renderer: { getSelectedText?: () => string | null },
  source: SelectionSource & { sourceText: string },
) {
  let captured: string | null = null
  return {
    onMouseDown: (event: { button?: number; isRightClick?: boolean }) => {
      if (event.isRightClick || event.button === 2) {
        const text = renderer.getSelectedText?.() ?? null
        captured = text && text.trim() ? text : null
      }
    },
    onAuxClick: (event: { button?: number; isRightClick?: boolean; x?: number; y?: number }) => {
      if (!event.isRightClick && event.button !== 2) return
      openMessageMenu({ ...source, selection: captured, x: event.x ?? 0, y: event.y ?? 0 })
      captured = null
    },
  }
}
