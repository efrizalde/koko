// Spoken results for a question deadline (`Deadline.tsx`). The countdown
// changed in silence: pausing, resuming, holding, crossing one minute,
// and running out were plain visual text, while the timer label drifted
// from the visible words. One polite announcer per approval speaks the
// exact visible line on each phase change. The ticking seconds never
// speak.
//
// Lines queue in this shared store, keyed by the approval id, not in a
// card. One mounted hint claims each line, a claimant leaving before
// delivery hands it to a remaining hint, and a delivered line holds for
// a beat before the next line can clear it. A newer phase replaces an
// undelivered older phase, so rapid pause and resume cannot speak stale
// state. Returning to the same phase does not repeat it.

export type DeadlineSpokenPhase = 'running' | 'paused' | 'held' | 'warning' | 'expired'

export interface DeadlineSpokenOffer {
  phase: 'running' | 'paused' | 'held'
  /** The default's label, or null when several questions fall back. */
  chosen: string | null
  /** The visible countdown, already formatted. */
  time: string
  remainingMs: number
}

interface DeadlineLine {
  id: number
  text: string
  phase: DeadlineSpokenPhase
  owner: string | null
  delivered: boolean
}

interface DeadlineEntry {
  queue: DeadlineLine[]
  nextLine: number
  /** Last phase and default offered, so a remount stays silent. */
  lastKey: string
  /** Last remaining time offered, so crossing one minute while away still warns on return. */
  lastRemainingMs: number | null
  warningDelivered: boolean
  /** Warning offered but replaced before delivery, so resume still owes it. */
  warningOwed: boolean
}

/** Abandoned cards cannot grow the store without bound. */
const MAX_ENTRIES = 32
/** A filled line stays long enough to be announced before the next clears it. */
export const DEADLINE_HOLD_MS = 600
const WARNING_MS = 60_000

let entries: ReadonlyMap<string, DeadlineEntry> = new Map()
const listeners = new Set<() => void>()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const notify = () => { for (const listener of listeners) listener() }

export const deadlineSpokenEntries = (): ReadonlyMap<string, DeadlineEntry> => entries
export function subscribeDeadlineSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(id: string, entry: DeadlineEntry): void {
  const next = new Map(entries)
  next.delete(id)
  next.set(id, entry)
  while (next.size > MAX_ENTRIES) {
    // A live deadline keeps its entry: only settled cards with nothing
    // queued may be forgotten to make room.
    const oldest = [...next.entries()].find(([key, value]) => key !== id && value.queue.length === 0)?.[0]
    if (!oldest) break
    const timer = holdTimers.get(oldest)
    if (timer) clearTimeout(timer)
    holdTimers.delete(oldest)
    next.delete(oldest)
  }
  entries = next
  notify()
}

const emptyEntry = (): DeadlineEntry => ({ queue: [], nextLine: 1, lastKey: '', lastRemainingMs: null, warningDelivered: false, warningOwed: false })

/** The exact visible hint line, without the announcer's closing period. */
export function deadlineVisibleLine({ phase, chosen, time }: Pick<DeadlineSpokenOffer, 'phase' | 'chosen' | 'time'>): string {
  if (phase === 'held') return 'Koko waits for your answer.'
  if (phase === 'paused') return `Paused while you choose. ${time} left`
  return `Going with ${chosen ? `“${chosen}”` : 'the defaults'} in ${time} unless you pick`
}

function spokenLine(phase: DeadlineSpokenPhase, offer: DeadlineSpokenOffer): string {
  if (phase === 'warning') return `One minute left. ${deadlineVisibleLine(offer)}.`
  if (phase === 'expired') return `Time is up. Going with ${offer.chosen ? `“${offer.chosen}”` : 'the defaults'}.`
  const visible = deadlineVisibleLine({ ...offer, phase })
  return visible.endsWith('.') ? visible : `${visible}.`
}

/**
 * Offer the current phase once. Running at zero is expiry. Running after
 * a longer remaining time was offered, at or under one minute, is the
 * one-minute warning until that warning has actually delivered.
 */
export function offerDeadlineSpoken(id: string, offer: DeadlineSpokenOffer): void {
  const entry = entries.get(id) ?? emptyEntry()
  let phase: DeadlineSpokenPhase = offer.phase
  if (offer.phase === 'running' && offer.remainingMs <= 0) phase = 'expired'
  else if (
    offer.phase === 'running'
    && offer.remainingMs <= WARNING_MS
    && !entry.warningDelivered
    && (entry.warningOwed || (entry.lastRemainingMs !== null && entry.lastRemainingMs > WARNING_MS))
  ) phase = 'warning'

  const key = `${phase}\0${offer.chosen ?? ''}`
  if (entry.lastKey === key) {
    if (entry.lastRemainingMs !== offer.remainingMs) setEntry(id, { ...entry, lastRemainingMs: offer.remainingMs })
    return
  }

  const queue = entry.queue.filter(line => line.delivered)
  queue.push({ id: entry.nextLine, text: spokenLine(phase, offer), phase, owner: null, delivered: false })
  setEntry(id, {
    ...entry,
    queue,
    nextLine: entry.nextLine + 1,
    lastKey: key,
    lastRemainingMs: offer.remainingMs,
    warningOwed: entry.warningOwed || phase === 'warning',
  })
}

export type DeadlineSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** The line at the head of the queue, for the hook's label key. */
export function deadlineHead(id: string): { id: number; text: string } | null {
  const head = entries.get(id)?.queue[0]
  return head ? { id: head.id, text: head.text } : null
}

/** Claim the head line for a mounted hint. Idempotent for the owner. */
export function claimDeadlineSpoken(id: string, instance: string): DeadlineSpokenClaim {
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
export function deliverDeadlineSpoken(id: string, lineId: number, instance: string): boolean {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (!entry || !head || head.id !== lineId || head.owner !== instance || head.delivered) return false
  const queue = [{ ...head, delivered: true }, ...entry.queue.slice(1)]
  setEntry(id, { ...entry, queue, warningDelivered: entry.warningDelivered || head.phase === 'warning', warningOwed: head.phase === 'warning' ? false : entry.warningOwed })
  const timer = setTimeout(() => {
    holdTimers.delete(id)
    const current = entries.get(id)
    if (current?.queue[0]?.id === lineId && current.queue[0].delivered) {
      setEntry(id, { ...current, queue: current.queue.slice(1) })
    }
  }, DEADLINE_HOLD_MS)
  holdTimers.set(id, timer)
  return true
}

/** The claiming hint left: a remaining hint may take an undelivered line. */
export function releaseDeadlineSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (entry && head && !head.delivered && head.owner === instance) {
    setEntry(id, { ...entry, queue: [{ ...head, owner: null }, ...entry.queue.slice(1)] })
  }
}

export function resetDeadlineSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  entries = new Map()
  notify()
}
