// What a screen reader hears while a secret request card answers
// (`Secret.tsx`). The busy button relabels and the failure line is plain
// text, so neither reliably speaks. One polite announcer per card speaks
// the busy line and the exact failure. A landed answer stays silent: the
// card leaves and the thread moves on. The secret value never enters this
// model, only which button was pressed.
//
// Lines live in this shared store, keyed by the approval id, not in a card.
// The same thread can show in two panes, and local state would speak in
// both or again on return. One mounted card claims each line, a claimant
// leaving before delivery hands it to a remaining card, and a delivered
// line never repeats. A busy offer also claims the answer itself, so the
// second pane cannot submit or decline over the first press, and it
// mirrors the pressed action as its busy state. Settling forgets the
// entry, so nothing speaks after the card is answered.

export type SecretRequestAction = 'save' | 'decline'

export function secretRequestBusyLine(action: SecretRequestAction): string {
  return action === 'save' ? 'Saving the secret.' : 'Declining the secret request.'
}

/** The card's failure line, shared with the visible text so they cannot drift. */
export const SECRET_REQUEST_ERROR = 'Unable to send your answer. Check the connection and try again.'

interface SecretRequestSpokenEntry {
  line: string
  phase: 'busy' | 'error'
  action: SecretRequestAction | null
  owner: string | null
  delivered: boolean
  attempt: number
}

/** Abandoned cards cannot grow the store without bound. */
const MAX_ENTRIES = 32

let entries: ReadonlyMap<string, SecretRequestSpokenEntry> = new Map()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const secretRequestSpokenEntries = (): ReadonlyMap<string, SecretRequestSpokenEntry> => entries
export function subscribeSecretRequestSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(id: string, entry: SecretRequestSpokenEntry): void {
  const next = new Map(entries)
  next.delete(id)
  next.set(id, entry)
  while (next.size > MAX_ENTRIES) next.delete(next.keys().next().value as string)
  entries = next
  notify()
}

function offer(id: string, line: string, phase: 'busy' | 'error', action: SecretRequestAction | null = null): void {
  const attempt = (entries.get(id)?.attempt ?? 0) + 1
  setEntry(id, { line, phase, action, owner: null, delivered: false, attempt })
}

/** The answer in flight for this card, in every pane showing it. */
export function secretRequestBusyAction(id: string): SecretRequestAction | null {
  const entry = entries.get(id)
  return entry?.phase === 'busy' ? entry.action : null
}

/**
 * Claim the answer and offer its busy line. False when another press is
 * already in flight for this card, in either pane.
 */
export function offerSecretRequestBusy(id: string, action: SecretRequestAction): boolean {
  if (entries.get(id)?.phase === 'busy') return false
  offer(id, secretRequestBusyLine(action), 'busy', action)
  return true
}

/** Offer the failure line. The next press may retry, so busy is released. */
export function offerSecretRequestError(id: string): void {
  offer(id, SECRET_REQUEST_ERROR, 'error')
}

export type SecretRequestSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** Claim the current line for a mounted card. Idempotent for the owner. */
export function claimSecretRequestSpoken(id: string, instance: string): SecretRequestSpokenClaim {
  const entry = entries.get(id)
  if (!entry) return 'none'
  if (entry.delivered) return 'delivered'
  if (entry.owner === instance) return 'pending'
  if (entry.owner) return 'other'
  setEntry(id, { ...entry, owner: instance })
  return 'pending'
}

/** Mark the line delivered. Only the owner of that attempt can. */
export function deliverSecretRequestSpoken(id: string, attempt: number, instance: string): boolean {
  const entry = entries.get(id)
  if (!entry || entry.owner !== instance || entry.attempt !== attempt || entry.delivered) return false
  setEntry(id, { ...entry, delivered: true })
  return true
}

/** The claiming card left: a remaining card may take an undelivered line. */
export function releaseSecretRequestSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  if (entry?.owner === instance) setEntry(id, { ...entry, owner: null })
}

/** The answer landed: nothing may speak for this card again. */
export function forgetSecretRequestSpoken(id: string): void {
  if (!entries.has(id)) return
  const next = new Map(entries)
  next.delete(id)
  entries = next
  notify()
}

export function resetSecretRequestSpoken(): void {
  entries = new Map()
  notify()
}
