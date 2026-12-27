// The interaction state of the one card on screen: the highlighted row, whether the decline note is open, the choice in
// flight and its error. Module state, because digits and arrows also arrive from the composer (`Composer.tsx`), which is
// not a child of the card. Keyed by approval id; an answered card's entry goes with it (`forgetCardUi`).
import { useSyncExternalStore } from 'react'

export interface CardUi {
  highlight: number
  /** The decline note field is open. */
  note: boolean
  /** The row number being sent, or null. */
  sending: number | null
  error: string
  /** The clamped command, diff or plan shows in full. */
  expanded: boolean
}

const IDLE: CardUi = { highlight: 0, note: false, sending: null, error: '', expanded: false }
const cards = new Map<string, CardUi>()
const mounts = new Map<string, number>()
const listeners = new Set<() => void>()

/** A card's starting state when it differs from `IDLE` (a default answer highlighted first, or none at all). Stable objects, so
 *  `useSyncExternalStore` sees the same snapshot until the first patch. */
const starts = new Map<string, CardUi>()
export function setCardStart(id: string, start: Partial<CardUi>) {
  const current = starts.get(id)
  if (!current || Object.entries(start).some(([key, value]) => current[key as keyof CardUi] !== value)) starts.set(id, { ...IDLE, ...start })
}

export const getCardUi = (id: string): CardUi => cards.get(id) ?? starts.get(id) ?? IDLE

export function patchCardUi(id: string, patch: Partial<CardUi>) {
  cards.set(id, { ...getCardUi(id), ...patch })
  for (const listener of listeners) listener()
}

/**
 * Hold a card's shared state while any pane shows it. The same approval can
 * show in two panes: one pane leaving must not forget a sending row, or the
 * remaining pane would mirror idle controls and allow a second press while
 * the first, including a terminal decline row, is still shown sending.
 */
export function retainCardUi(id: string): () => void {
  mounts.set(id, (mounts.get(id) ?? 0) + 1)
  return () => forgetCardUi(id)
}

export function forgetCardUi(id: string) {
  const count = mounts.get(id) ?? 0
  if (count > 1) { mounts.set(id, count - 1); return }
  mounts.delete(id)
  starts.delete(id)
  if (cards.delete(id)) for (const listener of listeners) listener()
}

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const useCardUi = (id: string): CardUi => useSyncExternalStore(subscribe, () => getCardUi(id))

/** Composers with text in them (by draft key): a card that arrives while someone is typing never takes focus. */
const typing = new Set<string>()
export function setComposerEmpty(draftKey: string, empty: boolean) { if (empty) typing.delete(draftKey); else typing.add(draftKey) }
export const someoneIsTyping = (): boolean => typing.size > 0

/** Whether a card's root holds keyboard focus: stray typing stands down while it does (#255). */
let cardFocused = 0
export function noteCardFocus(gained: boolean) {
  cardFocused = Math.max(0, cardFocused + (gained ? 1 : -1))
}
export const cardHasFocus = () => cardFocused > 0

/** Moves keyboard focus to the card on screen (↑ ↓ in the empty composer). Set by the card's root while it is mounted. */
let focusRoot: (() => void) | null = null
/** Returns the unregister; a card that leaves after the next one arrived (its exit runs on) leaves the newer one registered. */
export const registerCardFocus = (focus: () => void) => {
  focusRoot = focus
  return () => { if (focusRoot === focus) focusRoot = null }
}
export const focusCard = () => focusRoot?.()

/** Key handlers of cards that are not built from `approvalCard` rows (sign-in, permission): the empty composer routes digits,
 *  ↑ ↓ and Esc to the card on screen through them, as it does through `handleCardKey`. Keyed by approval id. */
const cardKeys = new Map<string, (key: string) => boolean>()
export function registerCardKeys(approvalId: string, handler: (key: string) => boolean): () => void {
  cardKeys.set(approvalId, handler)
  return () => { if (cardKeys.get(approvalId) === handler) cardKeys.delete(approvalId) }
}
export const cardKeyHandler = (approvalId: string) => cardKeys.get(approvalId)
