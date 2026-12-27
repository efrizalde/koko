// The interaction state of a card on screen: the highlighted row, whether the decline note is open, the choice in
// flight and its error. Module state, because digits and arrows also arrive from the composer (`Composer.tsx`), which is
// not a child of the card. Keyed by approval id and held by every pane showing it: one pane leaving never resets the
// phase the remaining pane still shows. The sole pane leaving keeps that phase too, so returning shows the same
// highlight, expanded well, failure, or sending row instead of live rows that could answer twice. A failure landing
// while away stays for the return. A landed answer stays as a bounded tombstone (`settleCardUi`), so returning after
// it settles still refuses a second press. Settled entries no pane shows are evicted oldest first; a press in flight
// and a card on screen are never evicted.
import { useSyncExternalStore } from 'react'

export interface CardUi {
  highlight: number
  /** The decline note field is open. */
  note: boolean
  /** The typed decline note words, shared by every pane and kept on return. */
  noteText: string
  /** The row number being sent, or null. */
  sending: number | null
  error: string
  /** The clamped command, diff or plan shows in full. */
  expanded: boolean
  /** A terminal answer landed. The sending row stays and no second press runs. */
  landed: boolean
  /** When the computer-use answer floor lifts, claimed once across panes and returns. */
  answerableAt: number | null
}

const IDLE: CardUi = { highlight: 0, note: false, noteText: '', sending: null, error: '', expanded: false, landed: false, answerableAt: null }
const cards = new Map<string, CardUi>()
const listeners = new Set<() => void>()
const mounts = new Map<string, number>()
const MAX_CARDS = 32

/** A card's starting state when it differs from `IDLE` (a default answer highlighted first, or none at all). Stable objects, so
 *  `useSyncExternalStore` sees the same snapshot until the first patch. */
const starts = new Map<string, CardUi>()
export function setCardStart(id: string, start: Partial<CardUi>) {
  const current = starts.get(id)
  if (!current || Object.entries(start).some(([key, value]) => current[key as keyof CardUi] !== value)) starts.set(id, { ...IDLE, ...start })
}

export const getCardUi = (id: string): CardUi => cards.get(id) ?? starts.get(id) ?? IDLE

/**
 * Claim the answer-floor deadline once for this card and return the
 * milliseconds left. A second pane and a sole pane returning keep the
 * elapsed time instead of restarting the floor; returning after it
 * lifts is answerable at once.
 */
export function claimCardAnswerFloor(id: string, floorMs: number, now = Date.now()): number {
  if (floorMs <= 0) return 0
  const current = getCardUi(id).answerableAt
  if (current !== null) return Math.max(0, current - now)
  patchCardUi(id, { answerableAt: now + floorMs })
  return floorMs
}

export function patchCardUi(id: string, patch: Partial<CardUi>) {
  const current = getCardUi(id)
  // A landed terminal answer is a tombstone: a later patch may move the
  // highlight for display, but it cannot reopen the sending claim.
  const next = current.landed && patch.sending !== undefined ? { ...patch, sending: current.sending, landed: true } : patch
  cards.delete(id)
  cards.set(id, { ...current, ...next })
  pruneCardUi(id)
  for (const listener of listeners) listener()
}

/** Bounded cleanup for phase and landed tombstones no pane shows. */
function pruneCardUi(keep: string) {
  while (cards.size > MAX_CARDS) {
    const oldest = [...cards.entries()].find(([id, ui]) => id !== keep && !mounts.has(id) && (ui.sending === null || ui.landed))?.[0]
    if (!oldest) break
    cards.delete(oldest)
    starts.delete(oldest)
  }
  while (starts.size > MAX_CARDS) {
    const oldest = [...starts.keys()].find(id => id !== keep && !mounts.has(id) && !cards.has(id))
    if (!oldest) break
    starts.delete(oldest)
  }
}

/**
 * Panes showing one card. Leaving only drops the mount count: phase,
 * a press in flight, a failure, and a landed tombstone survive the sole
 * pane leaving and returning. Bounded cleanup runs on release.
 */
export function retainCardUi(id: string) {
  mounts.set(id, (mounts.get(id) ?? 0) + 1)
}
export function releaseCardUi(id: string) {
  const left = (mounts.get(id) ?? 1) - 1
  if (left > 0) mounts.set(id, left)
  else mounts.delete(id)
  pruneCardUi(id)
}

/**
 * A terminal answer landed, shown or away. Keep the sending row and
 * refuse every later press for this approval, including a return after
 * the card left. The tombstone is bounded by `pruneCardUi`.
 */
export function settleCardUi(id: string) {
  patchCardUi(id, { landed: true, error: '' })
}

export function forgetCardUi(id: string) {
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
