// What a screen reader hears while a provision request card answers
// (`Provision.tsx`). The primary button read Adding for every press,
// including Cancel, and a failure showed as plain red text, so neither
// reliably spoke. One polite announcer per card speaks the busy line for
// the action actually pressed, then the exact visible failure. A landed
// answer stays silent: the card leaves and the waiting work goes on. The
// folder path and env file names never enter this model, only the project
// and machine names already in the card title.
//
// Lines queue in this shared store, keyed by the approval id, not in a
// card. The same thread can show in two panes, and local state would speak
// in both, refuse a press silently in one, or repeat on return. One
// mounted card claims each line, a claimant leaving before delivery hands
// it to a remaining card, and a delivered line holds for a beat before the
// next line can clear it, so a fast failure cannot cut the busy line off.
// A busy offer also claims the answer itself and mirrors the pressed
// action and the failure to every pane, so a second pane shows the same
// disabled card instead of live-looking controls that silently refuse.

export interface ProvisionRequestAction {
  /** Visible primary label while this press is in flight. */
  busyLabel: string
  /** Spoken busy line, naming the press in plain words. */
  line: string
}

/** The card's failure line, shared with the visible text so they cannot drift. */
export const PROVISION_REQUEST_ERROR = 'Unable to send your answer. Check the connection and try again.'

interface ProvisionRequestLine {
  id: number
  text: string
  kind: 'busy' | 'error'
  owner: string | null
  delivered: boolean
}

interface ProvisionRequestEntry {
  busy: ProvisionRequestAction | null
  error: string
  queue: ProvisionRequestLine[]
  nextLine: number
}

/** Abandoned cards cannot grow the store without bound. */
const MAX_ENTRIES = 32
/** A filled line stays long enough to be announced before the next clears it. */
export const PROVISION_REQUEST_HOLD_MS = 600

let entries: ReadonlyMap<string, ProvisionRequestEntry> = new Map()
const listeners = new Set<() => void>()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const notify = () => { for (const listener of listeners) listener() }

export const provisionRequestSpokenEntries = (): ReadonlyMap<string, ProvisionRequestEntry> => entries
export function subscribeProvisionRequestSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(id: string, entry: ProvisionRequestEntry): void {
  const next = new Map(entries)
  next.delete(id)
  next.set(id, entry)
  while (next.size > MAX_ENTRIES) {
    const oldest = next.keys().next().value as string
    const timer = holdTimers.get(oldest)
    if (timer) clearTimeout(timer)
    holdTimers.delete(oldest)
    next.delete(oldest)
  }
  entries = next
  notify()
}

const emptyEntry = (): ProvisionRequestEntry => ({ busy: null, error: '', queue: [], nextLine: 1 })

/** The answer in flight for this card, in every pane showing it. */
export function provisionRequestBusyAction(id: string): ProvisionRequestAction | null {
  return entries.get(id)?.busy ?? null
}

/** The visible failure for this card, in every pane showing it. */
export function provisionRequestError(id: string): string {
  return entries.get(id)?.error ?? ''
}

/**
 * Claim the answer and offer its busy line. False when another press is
 * already in flight for this card, in either pane. A retry supersedes
 * undelivered lines from the failed attempt, since the person has already
 * acted on them and the new press is the one that matters now.
 */
export function offerProvisionRequestBusy(id: string, action: ProvisionRequestAction): boolean {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.busy) return false
  const queue = entry.queue.filter(line => line.delivered)
  queue.push({ id: entry.nextLine, text: action.line, kind: 'busy', owner: null, delivered: false })
  setEntry(id, { busy: action, error: '', queue, nextLine: entry.nextLine + 1 })
  return true
}

/** Offer the exact visible failure. The next press may retry, so busy is released. */
export function offerProvisionRequestError(id: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  const queue = [...entry.queue, { id: entry.nextLine, text: PROVISION_REQUEST_ERROR, kind: 'error' as const, owner: null, delivered: false }]
  setEntry(id, { busy: null, error: PROVISION_REQUEST_ERROR, queue, nextLine: entry.nextLine + 1 })
}

/** Editing the folder clears the visible failure in every pane. The spoken line still lands. */
export function clearProvisionRequestError(id: string): void {
  const entry = entries.get(id)
  if (entry?.error) setEntry(id, { ...entry, error: '' })
}

export type ProvisionRequestSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** The line at the head of the queue, for the hook's label key. */
export function provisionRequestHead(id: string): { id: number; text: string } | null {
  const head = entries.get(id)?.queue[0]
  return head ? { id: head.id, text: head.text } : null
}

/** Claim the head line for a mounted card. Idempotent for the owner. */
export function claimProvisionRequestSpoken(id: string, instance: string): ProvisionRequestSpokenClaim {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (!entry || !head) return 'none'
  if (head.delivered) return 'delivered'
  if (head.owner === instance) return 'pending'
  if (head.owner) return 'other'
  setEntry(id, { ...entry, queue: [{ ...head, owner: instance }, ...entry.queue.slice(1)] })
  return 'pending'
}

/** Mark the head line delivered and hold it before the next line clears it. */
export function deliverProvisionRequestSpoken(id: string, lineId: number, instance: string): boolean {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (!entry || !head || head.id !== lineId || head.owner !== instance || head.delivered) return false
  setEntry(id, { ...entry, queue: [{ ...head, delivered: true }, ...entry.queue.slice(1)] })
  const timer = setTimeout(() => {
    holdTimers.delete(id)
    const current = entries.get(id)
    if (current?.queue[0]?.id === lineId && current.queue[0].delivered) {
      setEntry(id, { ...current, queue: current.queue.slice(1) })
    }
  }, PROVISION_REQUEST_HOLD_MS)
  holdTimers.set(id, timer)
  return true
}

/** The claiming card left: a remaining card may take an undelivered line. */
export function releaseProvisionRequestSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (entry && head && !head.delivered && head.owner === instance) {
    setEntry(id, { ...entry, queue: [{ ...head, owner: null }, ...entry.queue.slice(1)] })
  }
}

/** The answer landed: nothing may speak for this card again. */
export function forgetProvisionRequestSpoken(id: string): void {
  if (!entries.has(id)) return
  const timer = holdTimers.get(id)
  if (timer) clearTimeout(timer)
  holdTimers.delete(id)
  const next = new Map(entries)
  next.delete(id)
  entries = next
  notify()
}

export function resetProvisionRequestSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  entries = new Map()
  notify()
}
