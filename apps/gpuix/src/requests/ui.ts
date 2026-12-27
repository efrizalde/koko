// The interaction state of the one card on screen: the highlighted row, whether the decline note is open, the choice in
// flight and its error. Module state, because digits and arrows also arrive from the composer (`Composer.tsx`), which is
// not a child of the card. Keyed by approval id. A pane leaving does not forget the phase: the same approval can return
// after the reader switches away, and its note, error, send, or cancel claim must still be the one they left. Unmounted
// idle entries are bounded below; a send or cancel in flight is never evicted before it settles.
import { useSyncExternalStore } from 'react'

export interface CardUi {
  highlight: number
  /** The decline note field is open. */
  note: boolean
  /** The decline note as typed, shared by every pane and kept when the sole pane switches away and returns. */
  noteText: string
  /** The row number being sent, or null. */
  sending: number | null
  /** The send landed and the approval is leaving: the row stays locked until bounded idle cleanup. */
  sent: boolean
  /** A turn cancel from this card is in flight: every pane mirrors the lock. */
  cancelling: boolean
  /** The cancel landed and the card is leaving: the lock stays until bounded idle cleanup. */
  cancelled: boolean
  error: string
  /** The clamped command, diff or plan shows in full. */
  expanded: boolean
  /** When the computer-use answer floor lifts, claimed on first sight so leaving and returning keeps the elapsed time. */
  answerableAt: number | null
}

const IDLE: CardUi = { highlight: 0, note: false, noteText: '', sending: null, sent: false, cancelling: false, cancelled: false, error: '', expanded: false, answerableAt: null }
const cards = new Map<string, CardUi>()
const mounts = new Map<string, number>()
const listeners = new Set<() => void>()
/** Abandoned approvals cannot grow the store without bound. Only unmounted idle entries count. */
const MAX_IDLE_ENTRIES = 32

/** A card's starting state when it differs from `IDLE` (a default answer highlighted first, or none at all). Stable objects, so
 *  `useSyncExternalStore` sees the same snapshot until the first patch. */
const starts = new Map<string, CardUi>()
export function setCardStart(id: string, start: Partial<CardUi>) {
  const current = starts.get(id)
  if (!current || Object.entries(start).some(([key, value]) => current[key as keyof CardUi] !== value)) starts.set(id, { ...IDLE, ...start })
}

export const getCardUi = (id: string): CardUi => cards.get(id) ?? starts.get(id) ?? IDLE

const notify = () => { for (const listener of listeners) listener() }
const active = (ui: CardUi): boolean => ui.cancelling || (ui.sending !== null && !ui.sent)

/** Drop the oldest unmounted idle entries past the bound. Mounted cards and in-flight claims stay. */
function pruneIdleCardUi() {
  const ids = [...new Set([...cards.keys(), ...starts.keys()])]
  let idle = ids.filter(id => !mounts.has(id) && !active(getCardUi(id)))
  let changed = false
  while (idle.length > MAX_IDLE_ENTRIES) {
    const oldest = idle[0]
    idle = idle.slice(1)
    starts.delete(oldest)
    changed = cards.delete(oldest) || changed
  }
  if (changed) notify()
}

export function patchCardUi(id: string, patch: Partial<CardUi>) {
  const current = getCardUi(id)
  // A settled send is a tombstone: a later patch may move the highlight
  // for display, but it cannot reopen the sending claim.
  const guarded = current.sent && patch.sending !== undefined ? { ...patch, sending: current.sending, sent: true } : patch
  const next = { ...current, ...guarded }
  cards.delete(id)
  cards.set(id, next)
  notify()
  pruneIdleCardUi()
}

/**
 * Claim the answer floor on first sight and return what remains of it. The deadline is shared, so a second
 * pane and a sole pane returning after switching away keep the elapsed time instead of restarting the floor.
 */
export function claimCardAnswerFloor(id: string, floorMs: number, now = Date.now()): number {
  if (floorMs <= 0) return 0
  const current = getCardUi(id).answerableAt
  if (current !== null) return Math.max(0, current - now)
  patchCardUi(id, { answerableAt: now + floorMs })
  return floorMs
}

/**
 * Claim the one send for a card, synchronously: the same card in two panes shares this state, so a second
 * press (a decline note sent from both panes, a repeated Return) sees the claim and sends nothing. The claim
 * survives the sole pane leaving and returning, until the send settles or the approval is gone.
 */
export function claimCardSend(id: string, row: number): boolean {
  const ui = getCardUi(id)
  if (ui.sending !== null || ui.sent || ui.cancelling || ui.cancelled) return false
  patchCardUi(id, { sending: row, sent: false, error: '', note: false })
  return true
}

/** The send landed: keep the row locked while the approval leaves, then let bounded idle cleanup take it. */
export function settleCardSend(id: string) {
  if (getCardUi(id).sending !== null) patchCardUi(id, { sent: true })
}

/**
 * Claim the one cancel for a card, synchronously in the shared state: the same card in two panes
 * mirrors the lock (rows, note field, and keys disabled in both), and no choice or decline can
 * start over the interrupt. A send in flight keeps its claim, so cancel never starts over it.
 */
export function claimCardCancel(id: string): boolean {
  const ui = getCardUi(id)
  if (ui.sending !== null || ui.sent || ui.cancelling || ui.cancelled) return false
  patchCardUi(id, { cancelling: true })
  return true
}

/** The cancel settled: a failure releases the lock for the retry, a landed cancel keeps it until bounded idle cleanup. */
export function settleCardCancel(id: string, landed: boolean) {
  patchCardUi(id, { cancelling: false, cancelled: landed })
}

/**
 * Hold a card's shared state while a pane shows it, returning the release for the effect cleanup.
 * This is the one retain API every request card uses. Releasing the last pane preserves the phase
 * for a return to the same approval; bounded idle cleanup, not the unmount, forgets abandoned cards.
 */
export function retainCardUi(id: string): () => void {
  mounts.set(id, (mounts.get(id) ?? 0) + 1)
  const current = cards.get(id)
  if (current) { cards.delete(id); cards.set(id, current) }
  let released = false
  return () => {
    if (released) return
    released = true
    forgetCardUi(id)
  }
}

/** Release one pane's hold. The phase stays for a return, subject to bounded idle cleanup. */
export function forgetCardUi(id: string) {
  const count = mounts.get(id) ?? 0
  if (count > 1) mounts.set(id, count - 1)
  else mounts.delete(id)
  pruneIdleCardUi()
}

/** Test reset: production cleanup is the bounded idle prune above. */
export function resetCardUi() {
  cards.clear()
  starts.clear()
  mounts.clear()
  cardKeys.clear()
  notify()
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
