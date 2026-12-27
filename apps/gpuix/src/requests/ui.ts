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
  /** A turn cancel from this card is in flight: every pane mirrors the lock. */
  cancelling: boolean
  /** The cancel landed and the card is leaving: the lock stays until the last pane goes. */
  cancelled: boolean
  error: string
  /** The clamped command, diff or plan shows in full. */
  expanded: boolean
}

const IDLE: CardUi = { highlight: 0, note: false, sending: null, cancelling: false, cancelled: false, error: '', expanded: false }
const cards = new Map<string, CardUi>()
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
 * Claim the one send for a card, synchronously: the same card in two panes shares this state, so a second
 * press (a decline note sent from both panes, a repeated Return) sees the claim and sends nothing.
 */
export function claimCardSend(id: string, row: number): boolean {
  const ui = getCardUi(id)
  if (ui.sending !== null || ui.cancelling || ui.cancelled) return false
  patchCardUi(id, { sending: row, error: '', note: false })
  return true
}

/**
 * Claim the one cancel for a card, synchronously in the shared state: the same card in two panes
 * mirrors the lock (rows, note field, and keys disabled in both), and no choice or decline can
 * start over the interrupt. A send in flight keeps its claim, so cancel never starts over it.
 */
export function claimCardCancel(id: string): boolean {
  const ui = getCardUi(id)
  if (ui.sending !== null || ui.cancelling || ui.cancelled) return false
  patchCardUi(id, { cancelling: true })
  return true
}

/** The cancel settled: a failure releases the lock for the retry, a landed cancel keeps it until the card leaves. */
export function settleCardCancel(id: string, landed: boolean) {
  patchCardUi(id, { cancelling: false, cancelled: landed })
}

export function forgetCardUi(id: string) {
  starts.delete(id)
  mounts.delete(id)
  if (cards.delete(id)) for (const listener of listeners) listener()
}

/** Panes showing one card: its shared state goes only when the last pane leaves, so one pane
 *  switching away never unlocks or resets the card the other pane still shows. */
const mounts = new Map<string, number>()
export function retainCardUi(id: string) {
  mounts.set(id, (mounts.get(id) ?? 0) + 1)
}
export function releaseCardUi(id: string) {
  const left = (mounts.get(id) ?? 1) - 1
  if (left > 0) mounts.set(id, left)
  else forgetCardUi(id)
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
