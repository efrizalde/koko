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
import { cleanSelectionCopy, codeSelectionLanguage, quotedSelectionCopy } from './selectionCopy.ts'
import { inlineCodeExpansion } from './inlineCodeSelection.ts'
import type { TextSelectionRange } from '../native/api.ts'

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
  /** Set when the selection lies inside a fenced code block: its language, '' when unnamed (#312). */
  codeLanguage?: string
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

interface SelectionRenderer {
  getSelectedText?: () => string | null
  getTextSelection?: () => TextSelectionRange[] | null
  setTextSelection?: (elementId: number, sub: number, start: number, end: number) => void
}

// The second press of a double click, noted on mouse-down (where the count
// is reported) so the mouse-up that ends it can grow a word inside inline
// code to the whole snippet (#1622). A release far from the press is a
// drag, and a drag keeps exactly what it dragged over.
let doublePress: { paneId: string; threadId: ThreadId; seq: number; role: QuoteRole; x?: number; y?: number; at: number } | null = null

function takeDoublePress(event: { x?: number; y?: number; clickCount?: number }, source: SelectionSource): boolean {
  const press = doublePress
  doublePress = null
  if ((event.clickCount ?? 1) >= 2) return true
  if (!press || Date.now() - press.at > 1000) return false
  if (press.paneId !== source.paneId || press.threadId !== source.threadId || press.seq !== source.seq || press.role !== source.role) return false
  if (press.x !== undefined && event.x !== undefined && Math.abs(press.x - event.x) > 6) return false
  if (press.y !== undefined && event.y !== undefined && Math.abs(press.y - event.y) > 6) return false
  return true
}

/** A mouse-up inside quotable prose: record the selection it ended, if there is one. */
export function noteQuoteMouseUp(
  renderer: SelectionRenderer,
  event: { x?: number; y?: number; button?: number; clickCount?: number },
  source: SelectionSource,
) {
  if (event.button !== undefined && event.button !== 0) return
  const doubled = takeDoublePress(event, source)
  const raw = renderer.getSelectedText?.() ?? null
  let text = raw ? cleanSelectionCopy(raw) : null
  if (!text || !text.trim()) return
  const { sourceText, ...where } = source
  if (doubled && sourceText && renderer.getTextSelection && renderer.setTextSelection) {
    const ranges = renderer.getTextSelection()
    const range = Array.isArray(ranges) && ranges.length === 1 ? ranges[0]! : null
    // Only the run the word was read from may grow, never another selection.
    if (range && range.text.slice(range.start, range.end).trim() === text.trim()) {
      const expanded = inlineCodeExpansion(range, sourceText)
      if (expanded) {
        try {
          renderer.setTextSelection(range.elementId, range.sub, expanded.start, expanded.end)
          text = expanded.text
        } catch { /* a stale run keeps the word selection */ }
      }
    }
  }
  const copyText = sourceText ? quotedSelectionCopy(text, sourceText) ?? undefined : undefined
  const codeLanguage = sourceText ? codeSelectionLanguage(text, sourceText) ?? undefined : undefined
  setQuoteSelection({ ...where, ...selectionScope(source), text, ...(copyText ? { copyText } : {}), ...(codeLanguage !== undefined ? { codeLanguage } : {}), x: event.x ?? 0, y: event.y ?? 0 })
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
  /** Set when the captured selection lies inside a fenced code block (#312). */
  codeLanguage?: string | null
  x: number
  y: number
}

export function menuSelection(menu: MessageMenuState): QuoteSelection | null {
  const { paneId, threadId, machineId, generation, seq, role, selection, selectionCopy, codeLanguage, x, y } = menu
  return selection ? { paneId, threadId, machineId, generation, seq, role, text: selection, ...(selectionCopy ? { copyText: selectionCopy } : {}), ...(codeLanguage != null ? { codeLanguage } : {}), x, y } : null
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
  let capturedCode: string | null = null
  let scope: SelectionScope | undefined
  return {
    onMouseDown: (event: { button?: number; isRightClick?: boolean; x?: number; y?: number; clickCount?: number }) => {
      if (!event.isRightClick && (event.button ?? 0) === 0 && (event.clickCount ?? 1) >= 2) {
        doublePress = { paneId: source.paneId, threadId: source.threadId, seq: source.seq, role: source.role, x: event.x, y: event.y, at: Date.now() }
      }
      if (event.isRightClick || event.button === 2) {
        const raw = renderer.getSelectedText?.() ?? null
        const text = raw ? cleanSelectionCopy(raw) : null
        const scopeAtPress = selectionScope(source)
        const samePane = !current || (current.paneId === source.paneId && current.threadId === source.threadId
          && current.machineId === scopeAtPress.machineId && current.generation === scopeAtPress.generation)
        captured = samePane && text?.trim() ? text : null
        capturedCopy = captured ? quotedSelectionCopy(captured, source.sourceText) : null
        capturedCode = captured ? codeSelectionLanguage(captured, source.sourceText) : null
        scope = captured ? scopeAtPress : undefined
      }
    },
    onAuxClick: (event: { button?: number; isRightClick?: boolean; x?: number; y?: number }) => {
      if (!event.isRightClick && event.button !== 2) return
      openMessageMenu({ ...source, ...scope, selection: captured, ...(capturedCopy ? { selectionCopy: capturedCopy } : {}), ...(capturedCode !== null ? { codeLanguage: capturedCode } : {}), x: event.x ?? 0, y: event.y ?? 0 })
      scope = undefined
      captured = null
      capturedCopy = null
      capturedCode = null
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
