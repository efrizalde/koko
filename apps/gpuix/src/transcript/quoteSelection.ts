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
import { getPane } from '../state.ts'
import { cleanSelectionCopy, quotedSelectionCopy } from './selectionCopy.ts'

interface SelectionScope {
  machineId?: string
  generation?: number
}

function selectionScope(source: SelectionSource): SelectionScope {
  const pane = getPane(source.paneId)
  return pane?.selectedId === source.threadId ? { machineId: pane.machineId, generation: pane.generation } : {}
}

export interface QuoteSelection extends SelectionScope {
  /** The pane the selection was made in; quoting focuses that pane's composer. */
  paneId: string
  threadId: ThreadId
  /** The message the selection ended in. */
  seq: number
  role: QuoteRole
  text: string
  /** The copy form when it differs: quote markers restored (#717). Quoting keeps `text`. */
  copyText?: string
  x: number
  y: number
}

/** Where a selection came from, as the row that ended it knows. */
export interface SelectionSource {
  paneId: string
  threadId: ThreadId
  seq: number
  role: QuoteRole
  /** The message source, so a copy from inside a quote keeps its markers (#717). */
  sourceText?: string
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
  const raw = renderer.getSelectedText?.() ?? null
  const text = raw ? cleanSelectionCopy(raw) : null
  if (!text || !text.trim()) return
  const { sourceText, ...where } = source
  const copyText = sourceText ? quotedSelectionCopy(text, sourceText) ?? undefined : undefined
  setQuoteSelection({ ...where, ...selectionScope(source), text, ...(copyText ? { copyText } : {}), x: event.x ?? 0, y: event.y ?? 0 })
}

// ---- the right-click message menu ----

export interface MessageMenuState extends SelectionScope {
  paneId: string
  threadId: ThreadId
  seq: number
  role: QuoteRole
  /** The whole message source: Copy's fallback when nothing is selected. */
  sourceText: string
  /** The selection as it stood on mouse-down, before the platform could replace it. */
  selection: string | null
  /** The selection's copy form when quote markers were restored (#717). */
  selectionCopy?: string | null
  x: number
  y: number
}

export function menuSelection(menu: MessageMenuState): QuoteSelection | null {
  const { paneId, threadId, machineId, generation, seq, role, selection, selectionCopy, x, y } = menu
  return selection ? { paneId, threadId, machineId, generation, seq, role, text: selection, ...(selectionCopy ? { copyText: selectionCopy } : {}), x, y } : null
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
  let capturedCopy: string | null = null
  let scope: SelectionScope | undefined
  return {
    onMouseDown: (event: { button?: number; isRightClick?: boolean }) => {
      if (event.isRightClick || event.button === 2) {
        const raw = renderer.getSelectedText?.() ?? null
        const text = raw ? cleanSelectionCopy(raw) : null
        const scopeAtPress = selectionScope(source)
        const samePane = !current || (current.paneId === source.paneId && current.threadId === source.threadId
          && current.machineId === scopeAtPress.machineId && current.generation === scopeAtPress.generation)
        captured = samePane && text?.trim() ? text : null
        capturedCopy = captured ? quotedSelectionCopy(captured, source.sourceText) : null
        scope = captured ? scopeAtPress : undefined
      }
    },
    onAuxClick: (event: { button?: number; isRightClick?: boolean; x?: number; y?: number }) => {
      if (!event.isRightClick && event.button !== 2) return
      openMessageMenu({ ...source, ...scope, selection: captured, ...(capturedCopy ? { selectionCopy: capturedCopy } : {}), x: event.x ?? 0, y: event.y ?? 0 })
      scope = undefined
      captured = null
      capturedCopy = null
    },
  }
}

let windowSelectionActive: boolean | null = null
const windowSelectionListeners = new Set<(active: boolean | null) => void>()
/** Whether the window currently has an active text selection (`null` before any native selection event). */
export const hasWindowSelection = (): boolean | null => windowSelectionActive
export const noteWindowSelectionChange = (active: boolean | null) => {
  windowSelectionActive = active
  windowSelectionListeners.forEach((listener) => listener(active))
}
/** Follow selection activity, for a surface that keeps its content painted while text is selected. */
export function subscribeWindowSelection(listener: (active: boolean | null) => void): () => void {
  windowSelectionListeners.add(listener)
  return () => windowSelectionListeners.delete(listener)
}
