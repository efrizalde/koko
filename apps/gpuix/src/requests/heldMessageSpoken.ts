// What a screen reader hears for a held message row (`Activity.tsx`).
// The row arrived in silence, its expand toggle was mouse only, and a
// failed Deliver or Dismiss showed as plain red text. One polite
// announcer per thread speaks a live arrival once, the busy line for the
// press actually made, the exact visible failure, and the result. The
// message body and held reason never enter this model, only the visible
// headline, purpose, and choice labels the caller passes in.
//
// Lines queue in this shared store, keyed by machine, thread, and
// message, not in a row. The same thread can show in two panes, and
// local state would speak in both, refuse a press silently in one, or
// lose the result when the row leaves. One mounted announcer claims
// each line for the thread, and a claimant leaving hands it to a
// remaining pane, even after its label filled: leaving during the hold
// can cut the announcement off, so the line is offered again there. A
// delivered line otherwise holds for a beat before the next line can
// clear it, so a fast result cannot cut the busy line off. A busy
// offer also claims the decision itself and mirrors the pressed action
// and the failure to every pane, so a second pane shows
// the same disabled row instead of live-looking controls that silently
// refuse. Identical message ids on different machines stay independent.

export type HeldMessageAction = 'deliver' | 'dismiss'

interface HeldMessageLine {
  seq: number
  kind: 'ask' | 'busy' | 'error' | 'result'
  text: string
  owner: string | null
  delivered: boolean
}

interface HeldMessageEntry {
  busy: HeldMessageAction | null
  error: string
  askOffered: boolean
  done: boolean
  queue: HeldMessageLine[]
}

/** Idle entries cannot grow the store without bound. Queued lines are never evicted. */
const MAX_IDLE_ENTRIES = 32
/** A filled line stays long enough to be announced before the next clears it. */
export const HELD_MESSAGE_HOLD_MS = 600

let entries: ReadonlyMap<string, HeldMessageEntry> = new Map()
let nextSeq = 1
const listeners = new Set<() => void>()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
/** Mounted announcers per scope, so a leaving owner knows if a pane remains. */
const announcers = new Map<string, Set<string>>()
const notify = () => { for (const listener of listeners) listener() }

export const heldMessageKey = (machineId: string | undefined, threadId: string, messageId: string): string =>
  `${machineId ?? 'local'}\0${threadId}\0${messageId}`
export const heldMessageScope = (machineId: string | undefined, threadId: string): string =>
  `${machineId ?? 'local'}\0${threadId}`

export const heldMessageSpokenEntries = (): ReadonlyMap<string, HeldMessageEntry> => entries
export function subscribeHeldMessageSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(key: string, entry: HeldMessageEntry): void {
  const next = new Map(entries)
  next.delete(key)
  next.set(key, entry)
  let idle = [...next.values()].filter(e => !e.busy && e.queue.length === 0).length
  for (const [oldest, value] of next) {
    if (idle <= MAX_IDLE_ENTRIES) break
    if (!value.busy && value.queue.length === 0) { next.delete(oldest); idle-- }
  }
  entries = next
  notify()
}

const emptyEntry = (): HeldMessageEntry => ({ busy: null, error: '', askOffered: false, done: false, queue: [] })
const line = (kind: HeldMessageLine['kind'], text: string): HeldMessageLine => ({ seq: nextSeq++, kind, text, owner: null, delivered: false })

/** The decision in flight for this message, in every pane showing it. */
export const heldMessageBusyAction = (key: string): HeldMessageAction | null => entries.get(key)?.busy ?? null
/** The visible failure for this message, in every pane showing it. */
export const heldMessageError = (key: string): string => entries.get(key)?.error ?? ''

/** Offer the arrival line once. Rows already there on open never call this. */
export function offerHeldMessageAsk(key: string, text: string): boolean {
  const entry = entries.get(key) ?? emptyEntry()
  if (entry.askOffered || entry.done || entry.busy) return false
  setEntry(key, { ...entry, askOffered: true, queue: [...entry.queue, line('ask', text)] })
  return true
}

/**
 * Claim the decision and offer its busy line. False when another press
 * is already in flight, in either pane. A retry supersedes undelivered
 * ask and failure lines, since the person has already acted on them.
 */
export function offerHeldMessageBusy(key: string, action: HeldMessageAction, text: string): boolean {
  const entry = entries.get(key) ?? emptyEntry()
  if (entry.busy || entry.done) return false
  const queue = entry.queue.filter(l => l.delivered)
  queue.push(line('busy', text))
  setEntry(key, { ...entry, busy: action, error: '', queue })
  return true
}

/** Offer the exact visible failure behind the busy line. Busy is released for a retry. */
export function offerHeldMessageError(key: string, error: string): void {
  const entry = entries.get(key) ?? emptyEntry()
  if (entry.done) return
  setEntry(key, { ...entry, busy: null, error, queue: [...entry.queue, line('error', error)] })
}

/** The decision landed: offer the result behind the busy line, then nothing speaks again. */
export function offerHeldMessageDone(key: string, text: string): void {
  const entry = entries.get(key) ?? emptyEntry()
  if (entry.done) return
  const queue = entry.queue.filter(l => l.delivered || l.kind === 'busy')
  queue.push(line('result', text))
  setEntry(key, { ...entry, busy: null, error: '', done: true, queue })
}

export interface HeldMessageHead { key: string; seq: number; text: string }

/** The earliest queued line for this thread, across its held messages. */
export function heldMessageHead(scope: string): HeldMessageHead | null {
  let head: HeldMessageHead | null = null
  for (const [key, entry] of entries) {
    if (!key.startsWith(`${scope}\0`)) continue
    const first = entry.queue[0]
    if (first && (!head || first.seq < head.seq)) head = { key, seq: first.seq, text: first.text }
  }
  return head
}

export type HeldMessageClaim = 'pending' | 'owned' | 'delivered' | 'other' | 'none'

/** A mounted announcer for this scope. Pair with `leaveHeldMessageSpoken`. */
export function joinHeldMessageSpoken(scope: string, instance: string): void {
  const mounted = announcers.get(scope) ?? new Set()
  mounted.add(instance)
  announcers.set(scope, mounted)
}

/**
 * Claim the thread's head line for a mounted announcer. Idempotent for
 * the owner: `owned` once its label filled, so the pane does not fill
 * it again. A delivered line with no owner was handed over by a pane
 * that left during its hold, so it claims again in a remaining pane,
 * whose label has not filled yet.
 */
export function claimHeldMessageSpoken(scope: string, instance: string): HeldMessageClaim {
  const head = heldMessageHead(scope)
  if (!head) return 'none'
  const entry = entries.get(head.key)!
  const first = entry.queue[0]
  if (first.owner === instance) return first.delivered ? 'owned' : 'pending'
  if (first.owner) return first.delivered ? 'delivered' : 'other'
  setEntry(head.key, { ...entry, queue: [{ ...first, owner: instance }, ...entry.queue.slice(1)] })
  return 'pending'
}

function startHold(key: string, seq: number): void {
  const timerKey = `${key}\0${seq}`
  const old = holdTimers.get(timerKey)
  if (old) clearTimeout(old)
  const timer = setTimeout(() => {
    holdTimers.delete(timerKey)
    const current = entries.get(key)
    if (!current || current.queue[0]?.seq !== seq || !current.queue[0].delivered) return
    const queue = current.queue.slice(1)
    if (current.done && queue.length === 0) {
      const next = new Map(entries)
      next.delete(key)
      entries = next
      notify()
    } else {
      setEntry(key, { ...current, queue })
    }
  }, HELD_MESSAGE_HOLD_MS)
  holdTimers.set(timerKey, timer)
}

function cancelHold(key: string, seq: number): void {
  const timerKey = `${key}\0${seq}`
  const timer = holdTimers.get(timerKey)
  if (timer) { clearTimeout(timer); holdTimers.delete(timerKey) }
}

/** Mark the head line delivered and hold it before the next line clears it. */
export function deliverHeldMessageSpoken(scope: string, seq: number, instance: string): boolean {
  const head = heldMessageHead(scope)
  if (!head || head.seq !== seq) return false
  const entry = entries.get(head.key)!
  const first = entry.queue[0]
  if (first.owner !== instance) return false
  // A handed over line is already marked delivered. Filling its label
  // in the new pane starts a fresh hold there.
  if (!first.delivered) setEntry(head.key, { ...entry, queue: [{ ...first, delivered: true }, ...entry.queue.slice(1)] })
  startHold(head.key, seq)
  return true
}

/**
 * An announcer left this scope. Its line hands over to a remaining
 * pane, delivered or not: the label filled in the leaving pane, but
 * the pane can go during the hold, before a screen reader speaks it,
 * and the hold timer would then clear a line nobody heard. Handing it
 * over can repeat a line that did speak, which beats losing it in
 * silence. With no pane remaining there is no handover: an undelivered
 * line speaks on return, and a delivered line holds, then clears, so
 * switching away and back does not repeat it.
 */
export function leaveHeldMessageSpoken(scope: string, instance: string): void {
  const mounted = announcers.get(scope)
  mounted?.delete(instance)
  if (mounted && mounted.size === 0) announcers.delete(scope)
  const head = heldMessageHead(scope)
  if (!head) return
  const entry = entries.get(head.key)!
  const first = entry.queue[0]
  const handedOver = first.delivered && !first.owner
  if (first.owner !== instance && !handedOver) return
  if (announcers.has(scope)) {
    if (first.owner === instance) {
      // Cancel the old hold, or it would clear the line early in its
      // new pane, whose own delivery starts a fresh hold.
      cancelHold(head.key, first.seq)
      setEntry(head.key, { ...entry, queue: [{ ...first, owner: null }, ...entry.queue.slice(1)] })
    }
    return
  }
  if (first.delivered) {
    // Nobody remains to take it. Keep an owner on the line so a return
    // during the hold stays silent, and make sure the hold runs: a
    // handed over line has no timer until its new pane delivers it.
    if (handedOver) setEntry(head.key, { ...entry, queue: [{ ...first, owner: instance }, ...entry.queue.slice(1)] })
    startHold(head.key, first.seq)
  } else if (first.owner === instance) {
    setEntry(head.key, { ...entry, queue: [{ ...first, owner: null }, ...entry.queue.slice(1)] })
  }
}

export function resetHeldMessageSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  announcers.clear()
  entries = new Map()
  nextSeq = 1
  notify()
}
