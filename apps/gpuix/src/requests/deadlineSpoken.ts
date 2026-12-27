// Spoken results for a question deadline (`Deadline.tsx`). The countdown
// changed in silence: pausing, resuming, holding, crossing one minute,
// and running out were plain visual text, while the timer label drifted
// from the visible words. One polite shell announcer per approval speaks
// the exact visible line on each phase change. The ticking seconds never
// speak.
//
// Lines queue in this shared store, keyed by the approval id, not in a
// card. The shell announcer claims each line, so a card or pane leaving
// cannot strand a pending expiry or clear a delivered line before its
// hold ends. Warning and expiry timers also live here, armed from the
// daemon's `ends_at`, so they still fire after the card and its ticking
// render leave. Pause and hold cancel them, resume rearms them, and a
// resolved answer silences anything not yet delivered. A newer phase
// replaces an undelivered older phase, so rapid pause and resume cannot
// speak stale state. Returning to the same phase does not repeat it.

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
  /** The default's label when a card has named it, else null for the defaults. */
  chosen: string | null
  /** The `ends_at` the shell timers are armed for, or null while paused, held, or settled. */
  armedEndsAt: number | null
  /** The approval resolved: no stale offer or timer may speak for it again. */
  settled: boolean
}

/** Abandoned cards cannot grow the store without bound. */
const MAX_ENTRIES = 32
/** A filled line stays long enough to be announced before the next clears it. */
export const DEADLINE_HOLD_MS = 600
const WARNING_MS = 60_000

let entries: ReadonlyMap<string, DeadlineEntry> = new Map()
const listeners = new Set<() => void>()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const deadlineTimers = new Map<string, { warning?: ReturnType<typeof setTimeout>; expiry?: ReturnType<typeof setTimeout> }>()
const notify = () => { for (const listener of listeners) listener() }

function clearDeadlineTimers(id: string): void {
  const timers = deadlineTimers.get(id)
  if (timers?.warning) clearTimeout(timers.warning)
  if (timers?.expiry) clearTimeout(timers.expiry)
  deadlineTimers.delete(id)
}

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
    const oldest = [...next.entries()].find(([key, value]) => key !== id && value.queue.length === 0 && value.armedEndsAt === null)?.[0]
    if (!oldest) break
    const timer = holdTimers.get(oldest)
    if (timer) clearTimeout(timer)
    holdTimers.delete(oldest)
    clearDeadlineTimers(oldest)
    next.delete(oldest)
  }
  entries = next
  notify()
}

const emptyEntry = (): DeadlineEntry => ({ queue: [], nextLine: 1, lastKey: '', lastRemainingMs: null, warningDelivered: false, warningOwed: false, chosen: null, armedEndsAt: null, settled: false })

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
  if (entry.settled) return
  let phase: DeadlineSpokenPhase = offer.phase
  if (offer.phase === 'running' && offer.remainingMs <= 0) phase = 'expired'
  else if (
    offer.phase === 'running'
    && offer.remainingMs <= WARNING_MS
    && !entry.warningDelivered
    && (entry.warningOwed || (entry.lastRemainingMs !== null && entry.lastRemainingMs > WARNING_MS))
  ) phase = 'warning'

  // Pause and hold lines carry no default label, so the shell offering
  // one before a card names the default and the card offering it after
  // are the same line, not a repeat.
  const key = phase === 'paused' || phase === 'held' ? phase : `${phase}\0${offer.chosen ?? ''}`
  if (entry.lastKey === key) {
    if (entry.lastRemainingMs !== offer.remainingMs || entry.chosen !== offer.chosen) {
      setEntry(id, { ...entry, chosen: offer.chosen, lastRemainingMs: offer.remainingMs })
    }
    return
  }

  // Pausing, holding, and running out end the armed wait. The shell
  // timers must not fire a warning or expiry the daemon no longer owns.
  if (phase === 'paused' || phase === 'held' || phase === 'expired') clearDeadlineTimers(id)
  const warningCrossed = phase === 'paused'
    && offer.remainingMs <= WARNING_MS
    && !entry.warningDelivered
    && entry.lastRemainingMs !== null
    && entry.lastRemainingMs > WARNING_MS
  const queue = entry.queue.filter(line => line.delivered)
  queue.push({ id: entry.nextLine, text: spokenLine(phase, offer), phase, owner: null, delivered: false })
  setEntry(id, {
    ...entry,
    queue,
    nextLine: entry.nextLine + 1,
    lastKey: key,
    lastRemainingMs: offer.remainingMs,
    warningOwed: phase === 'held' || phase === 'expired' ? false : entry.warningOwed || phase === 'warning' || warningCrossed,
    chosen: offer.chosen,
    armedEndsAt: phase === 'paused' || phase === 'held' || phase === 'expired' ? null : entry.armedEndsAt,
  })
}

export interface DeadlineSpokenArm {
  /** The default's label from the card. Omit it to keep the label already known. */
  chosen?: string | null
  /** The daemon's `ends_at` for the running wait. */
  endsAt: string | number | null
}

/**
 * Arm the shell warning and expiry timers for a running deadline. The
 * card may leave and its ticking render stop; these timers stay. Arming
 * the same `ends_at` again only refreshes the default's label. A new
 * `ends_at` on resume replaces both timers.
 */
export function armDeadlineSpoken(id: string, arm: DeadlineSpokenArm): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.settled) return
  const chosen = 'chosen' in arm ? arm.chosen ?? null : entry.chosen
  const endsAt = typeof arm.endsAt === 'number' ? arm.endsAt : arm.endsAt ? Date.parse(arm.endsAt) : Number.NaN
  if (!Number.isFinite(endsAt)) {
    cancelDeadlineSpoken(id, chosen)
    return
  }
  if (entry.armedEndsAt === endsAt && deadlineTimers.has(id)) {
    if (entry.chosen !== chosen) setEntry(id, { ...entry, chosen })
    return
  }

  clearDeadlineTimers(id)
  const remainingMs = endsAt - Date.now()
  if (remainingMs <= 0) {
    offerDeadlineSpoken(id, { phase: 'running', chosen, time: '0:00', remainingMs: 0 })
    return
  }

  const warningDue = remainingMs <= WARNING_MS
    && !entry.warningDelivered
    && (entry.warningOwed || (entry.lastRemainingMs !== null && entry.lastRemainingMs > WARNING_MS))
  setEntry(id, {
    ...entry,
    chosen,
    armedEndsAt: endsAt,
    lastRemainingMs: warningDue ? entry.lastRemainingMs : remainingMs,
  })

  const timers: { warning?: ReturnType<typeof setTimeout>; expiry?: ReturnType<typeof setTimeout> } = {}
  if (remainingMs > WARNING_MS && !entry.warningDelivered) {
    timers.warning = setTimeout(() => {
      const current = entries.get(id)
      if (!current || current.settled || current.armedEndsAt !== endsAt) return
      offerDeadlineSpoken(id, { phase: 'running', chosen: current.chosen, time: '1:00', remainingMs: WARNING_MS })
    }, remainingMs - WARNING_MS)
  }
  timers.expiry = setTimeout(() => {
    const current = entries.get(id)
    if (!current || current.settled || current.armedEndsAt !== endsAt) return
    offerDeadlineSpoken(id, { phase: 'running', chosen: current.chosen, time: '0:00', remainingMs: 0 })
  }, remainingMs)
  deadlineTimers.set(id, timers)

  // Resume, or a return after crossing while away, can owe the warning
  // already. It speaks once here; the expiry timer above stays armed.
  if (warningDue) {
    const seconds = Math.ceil(remainingMs / 1000)
    offerDeadlineSpoken(id, { phase: 'running', chosen, time: seconds >= 60 ? '1:00' : `0:${String(seconds).padStart(2, '0')}`, remainingMs })
  }
}

/** Pause or hold: cancel the shell timers until a resume rearms them. */
export function cancelDeadlineSpoken(id: string, chosen?: string | null): void {
  clearDeadlineTimers(id)
  const entry = entries.get(id)
  if (!entry) return
  const nextChosen = chosen === undefined ? entry.chosen : chosen
  if (entry.armedEndsAt !== null || entry.chosen !== nextChosen) {
    setEntry(id, { ...entry, chosen: nextChosen, armedEndsAt: null })
  }
}

/**
 * The approval resolved. An auto answer is the expiry itself, so it
 * speaks even when the resolved event beats the shell timer. Any other
 * answer silences undelivered deadline lines and cancels the timers; a
 * line already delivered keeps its hold. `known` names a deadline the
 * shell progress saw before any card offered or armed it.
 */
export function resolveDeadlineSpoken(id: string, auto: boolean, known = false): void {
  const entry = entries.get(id)
  if (!entry && !known) return
  clearDeadlineTimers(id)
  if (auto) {
    offerDeadlineSpoken(id, { phase: 'running', chosen: entry?.chosen ?? null, time: '0:00', remainingMs: 0 })
    const current = entries.get(id) ?? entry ?? emptyEntry()
    setEntry(id, { ...current, armedEndsAt: null, warningOwed: false, settled: true })
    return
  }
  const current = entry ?? emptyEntry()
  setEntry(id, {
    ...current,
    queue: current.queue.filter(line => line.delivered),
    armedEndsAt: null,
    warningOwed: false,
    settled: true,
  })
}

export type DeadlineSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** The line at the head of the queue, for the hook's label key. */
export function deadlineHead(id: string): { id: number; text: string } | null {
  const head = entries.get(id)?.queue[0]
  return head ? { id: head.id, text: head.text } : null
}

/** Claim the head line for the shell announcer. Idempotent for the owner. */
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

/** The claiming announcer left: a remaining announcer may take an undelivered line. */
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
  for (const id of [...deadlineTimers.keys()]) clearDeadlineTimers(id)
  entries = new Map()
  notify()
}
