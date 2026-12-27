// The interaction state of a card on screen: the highlighted row, whether the decline note is open, the choice in
// flight and its error. Module state, because digits and arrows also arrive from the composer (`Composer.tsx`), which is
// not a child of the card. Keyed by approval id and held by every pane showing it: one pane leaving never resets the
// sending row, highlight, or failure the remaining pane still shows. The entry goes when the last pane leaves, unless a
// press is still in flight: the sole pane leaving mid-send keeps the claim, so returning before the answer lands shows
// the sending row again instead of live rows that could answer twice. A failure landing while away stays for the return;
// a landed answer drops the entry when no pane is showing it, or on the last leave when one is (`settleCardUi`).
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
/** Answers that landed while a pane still shows the sending row: the entry drops on the last leave, not mid-send. */
const landed = new Set<string>()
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
  if (patch.sending != null) landed.delete(id)
  cards.set(id, { ...getCardUi(id), ...patch })
  for (const listener of listeners) listener()
}

/** Panes showing one card. Its shared state goes only when the last pane leaves, and never while a press is in flight. */
const mounts = new Map<string, number>()
export function retainCardUi(id: string) {
  mounts.set(id, (mounts.get(id) ?? 0) + 1)
}
export function releaseCardUi(id: string) {
  const left = (mounts.get(id) ?? 1) - 1
  if (left > 0) { mounts.set(id, left); return }
  mounts.delete(id)
  if (getCardUi(id).sending === null || landed.has(id)) forgetCardUi(id)
}

/**
 * The answer landed. No pane showing the card: drop the retained claim
 * now, since the card will not come back. A pane still showing it keeps
 * its sending row until the last leave, so the rows never flash live
 * over a landed answer.
 */
export function settleCardUi(id: string) {
  if (mounts.has(id)) landed.add(id)
  else forgetCardUi(id)
}

export function forgetCardUi(id: string) {
  mounts.delete(id)
  landed.delete(id)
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

/** Key handlers of cards that are not built from `approvalCard` rows (sign-in, permission, host key): the empty composer
 *  routes digits, ↑ ↓ and Esc to the card on screen through them, as it does through `handleCardKey`. Keyed by approval
 *  id, one handler per pane showing the card. The newest pane answers; when it leaves, the remaining pane's handler is
 *  restored, so its digits and arrows keep working instead of going dead with the pane that left. */
const cardKeys = new Map<string, Array<(key: string) => boolean>>()
export function registerCardKeys(approvalId: string, handler: (key: string) => boolean): () => void {
  const handlers = cardKeys.get(approvalId) ?? []
  handlers.push(handler)
  cardKeys.set(approvalId, handlers)
  return () => {
    const current = cardKeys.get(approvalId)
    if (!current) return
    const at = current.indexOf(handler)
    if (at >= 0) current.splice(at, 1)
    if (current.length === 0) cardKeys.delete(approvalId)
  }
}
export const cardKeyHandler = (approvalId: string) => cardKeys.get(approvalId)?.at(-1)
