// What a screen reader hears when a side question settles (`AsideStack.tsx`).
// Asking already speaks through the Working row and a failure through its
// alert, but an answer landed in silence. The settled line names only the
// result and the card's footnote: the question and answer stay browsable on
// the card, so a long answer is never read out unasked.
//
// Claims live in this shared store, keyed by the card's own id, not in a
// stack. The same thread can show in two panes, and local state would speak
// in both or again on return. One mounted stack claims the oldest
// undelivered line, the others stay quiet, and a delivered line never
// repeats. A claimant leaving before delivery hands the line to a remaining
// stack, and a line that settles while away speaks on return. Dismissing a
// card forgets its claim, so nothing speaks after the person closed it.
export function asideFootnote(running: boolean): string {
  return running
    ? 'Answered from the transcript so far. The agent kept working and never saw this.'
    : 'Answered from the transcript. The agent never saw this.'
}

export function asideAnsweredLine(running: boolean): string {
  return `Side question answered. ${asideFootnote(running)}`
}

export interface AsideSpokenCard {
  id: string
  line: string
}

interface AsideSpokenEntry {
  line: string
  owner: string | null
  delivered: boolean
}

let entries: ReadonlyMap<string, AsideSpokenEntry> = new Map()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const asideSpokenEntries = (): ReadonlyMap<string, AsideSpokenEntry> => entries
export function subscribeAsideSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(id: string, entry: AsideSpokenEntry): void {
  entries = new Map(entries).set(id, entry)
  notify()
}

/** The oldest answered card whose line has not been delivered yet. */
export function asideSpokenHead(cards: readonly AsideSpokenCard[]): AsideSpokenCard | null {
  return cards.find(card => !entries.get(card.id)?.delivered) ?? null
}

export type AsideSpokenClaim = 'pending' | 'delivered' | 'other'

/** Claim one card's line for a mounted stack. Idempotent for the owner. */
export function claimAsideSpoken(id: string, line: string, instance: string): AsideSpokenClaim {
  const entry = entries.get(id)
  if (!entry) {
    setEntry(id, { line, owner: instance, delivered: false })
    return 'pending'
  }
  if (entry.owner === instance) return entry.delivered ? 'delivered' : 'pending'
  if (!entry.owner && !entry.delivered) {
    setEntry(id, { ...entry, owner: instance })
    return 'pending'
  }
  return 'other'
}

/** Mark the line delivered. Only the owner, with the pinned words, can. */
export function deliverAsideSpoken(id: string, line: string, instance: string): boolean {
  const entry = entries.get(id)
  if (!entry || entry.owner !== instance || entry.line !== line || entry.delivered) return false
  setEntry(id, { ...entry, delivered: true })
  return true
}

/** A stack leaving before delivery hands the line to a remaining stack. */
export function releaseAsideSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  if (!entry || entry.owner !== instance || entry.delivered) return
  setEntry(id, { ...entry, owner: null })
}

/** A dismissed or dropped card speaks nothing, delivered or not. */
export function forgetAsideSpoken(id: string): void {
  if (!entries.has(id)) return
  const next = new Map(entries)
  next.delete(id)
  entries = next
  notify()
}

/** Tests only: start from no claims. */
export function resetAsideSpoken(): void {
  entries = new Map()
  notify()
}
