// What a screen reader hears while a password prompt card answers
// (`Prompt.tsx`). The card arrived in silence, its wrong-answer and
// failure lines were plain text, and the busy state was local to one
// pane, so the same thread in two panes could answer twice. One polite
// announcer per approval speaks the ask, the press actually made, and
// the exact visible failure. The entered value, the command, the prompt
// text, and the host fingerprint never enter this model. They stay
// browsable in the card.
//
// Lines queue in this shared store, keyed by the approval id, not in a
// card. One mounted card claims each line, a claimant leaving before
// delivery hands it to a remaining card, and a delivered line holds for
// a beat before the next line can clear it, so a fast failure cannot cut
// the busy line off. A busy offer also claims the answer itself and
// mirrors the pressed action and the failure to every pane, so a second
// pane shows the same disabled card instead of live-looking controls
// that silently refuse.

export interface PromptRequestAction {
  kind: 'send' | 'cancel' | 'trust' | 'refuse'
  /** Spoken busy line, naming the press in plain words. */
  line: string
}

interface PromptRequestLine {
  id: number
  text: string
  kind: 'ask' | 'busy' | 'error' | 'notice'
  /** Notices with the same key replace each other while undelivered. */
  key?: string
  owner: string | null
  delivered: boolean
}

interface PromptRequestEntry {
  busy: PromptRequestAction | null
  error: string
  /** The ask has been answered, delivered, or superseded. It never speaks again. */
  askDone: boolean
  /** Last highlight line offered, so two panes do not offer the same move twice. */
  lastHighlight: string
  queue: PromptRequestLine[]
  nextLine: number
}

/** Abandoned cards cannot grow the store without bound. */
const MAX_ENTRIES = 32
/** A filled line stays long enough to be announced before the next clears it. */
export const PROMPT_REQUEST_HOLD_MS = 600

let entries: ReadonlyMap<string, PromptRequestEntry> = new Map()
const listeners = new Set<() => void>()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const notify = () => { for (const listener of listeners) listener() }

export const promptRequestSpokenEntries = (): ReadonlyMap<string, PromptRequestEntry> => entries
export function subscribePromptRequestSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(id: string, entry: PromptRequestEntry): void {
  const next = new Map(entries)
  next.delete(id)
  next.set(id, entry)
  while (next.size > MAX_ENTRIES) {
    // A live card keeps its entry: only settled cards with nothing
    // queued may be forgotten to make room.
    const oldest = [...next.entries()].find(([key, value]) => key !== id && !value.busy && value.queue.length === 0)?.[0]
    if (!oldest) break
    const timer = holdTimers.get(oldest)
    if (timer) clearTimeout(timer)
    holdTimers.delete(oldest)
    next.delete(oldest)
  }
  entries = next
  notify()
}

const emptyEntry = (): PromptRequestEntry => ({ busy: null, error: '', askDone: false, lastHighlight: '', queue: [], nextLine: 1 })

/** The answer in flight for this card, in every pane showing it. */
export function promptRequestBusyAction(id: string): PromptRequestAction | null {
  return entries.get(id)?.busy ?? null
}

/** The visible failure for this card, in every pane showing it. */
export function promptRequestError(id: string): string {
  return entries.get(id)?.error ?? ''
}

/**
 * Offer the ask once. Updated words replace an undelivered ask, so a
 * thread title landing late is the version heard. Answering, delivery,
 * or a busy press settles it for good.
 */
export function offerPromptRequestAsk(id: string, text: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.askDone || entry.busy) return
  const queued = entry.queue.find(line => line.kind === 'ask' && !line.delivered)
  if (queued?.text === text) return
  const queue = queued
    ? entry.queue.map(line => line === queued ? { id: entry.nextLine, text, kind: 'ask' as const, owner: null, delivered: false } : line)
    : [...entry.queue, { id: entry.nextLine, text, kind: 'ask' as const, owner: null, delivered: false }]
  setEntry(id, { ...entry, queue, nextLine: entry.nextLine + 1 })
}

/**
 * Claim the answer and offer its busy line. False when another press is
 * already in flight for this card, in either pane. The press supersedes
 * every undelivered line from before it: the person has already acted on
 * the ask, the highlight, or the failure, and the new press is the one
 * that matters now. A delivered line keeps its hold.
 */
export function offerPromptRequestBusy(id: string, action: PromptRequestAction): boolean {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.busy) return false
  const queue = entry.queue.filter(line => line.delivered)
  queue.push({ id: entry.nextLine, text: action.line, kind: 'busy', owner: null, delivered: false })
  setEntry(id, { ...entry, busy: action, error: '', askDone: true, queue, nextLine: entry.nextLine + 1 })
  return true
}

/**
 * Offer the exact visible failure and release the press for a retry.
 * Only the press in flight may fail: a card mounting after the failure
 * already spoke does not offer it again, and a repeat failure after a
 * retry is a fresh line. The failure speaks before a notice offered
 * while the press was in flight, since the result matters first; the
 * notice still lands after it.
 */
export function offerPromptRequestError(id: string, text: string): void {
  const entry = entries.get(id)
  if (!entry?.busy || !text) return
  const queue = [...entry.queue]
  const noticeAt = queue.findIndex(line => line.kind === 'notice' && !line.delivered)
  const line = { id: entry.nextLine, text, kind: 'error' as const, owner: null, delivered: false }
  if (noticeAt >= 0) queue.splice(noticeAt, 0, line)
  else queue.push(line)
  setEntry(id, { ...entry, busy: null, error: text, queue, nextLine: entry.nextLine + 1 })
}

/** Typing clears the visible failure in every pane. The spoken line still lands. */
export function clearPromptRequestError(id: string): void {
  const entry = entries.get(id)
  if (entry?.error) setEntry(id, { ...entry, error: '' })
}

/**
 * A smaller result beside the answer: a highlight move, the command
 * well opening, the field showing its value. The latest undelivered
 * notice with the same key wins, so rapid moves coalesce. Highlight
 * moves are shared by both panes, so the same move offered twice
 * speaks once, while moving away and back speaks again. A notice
 * offered while a press is in flight queues behind the busy line:
 * the command well stays open for reading while the answer sends, so
 * opening or closing it then still speaks, exactly once.
 */
export function offerPromptRequestNotice(id: string, key: string, text: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  if (key === 'highlight' && entry.lastHighlight === text) return
  const queue = entry.queue.filter(line => line.delivered || line.kind !== 'notice' || line.key !== key)
  queue.push({ id: entry.nextLine, text, kind: 'notice', key, owner: null, delivered: false })
  setEntry(id, {
    ...entry,
    lastHighlight: key === 'highlight' ? text : entry.lastHighlight,
    queue,
    nextLine: entry.nextLine + 1,
  })
}

export type PromptRequestSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** The line at the head of the queue, for the hook's label key. */
export function promptRequestHead(id: string): { id: number; text: string } | null {
  const head = entries.get(id)?.queue[0]
  return head ? { id: head.id, text: head.text } : null
}

/** Claim the head line for a mounted card. Idempotent for the owner. */
export function claimPromptRequestSpoken(id: string, instance: string): PromptRequestSpokenClaim {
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
export function deliverPromptRequestSpoken(id: string, lineId: number, instance: string): boolean {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (!entry || !head || head.id !== lineId || head.owner !== instance || head.delivered) return false
  const queue = [{ ...head, delivered: true }, ...entry.queue.slice(1)]
  setEntry(id, { ...entry, askDone: entry.askDone || head.kind === 'ask', queue })
  const timer = setTimeout(() => {
    holdTimers.delete(id)
    const current = entries.get(id)
    if (current?.queue[0]?.id === lineId && current.queue[0].delivered) {
      setEntry(id, { ...current, queue: current.queue.slice(1) })
    }
  }, PROMPT_REQUEST_HOLD_MS)
  holdTimers.set(id, timer)
  return true
}

/** The claiming card left: a remaining card may take an undelivered line. */
export function releasePromptRequestSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (entry && head && !head.delivered && head.owner === instance) {
    setEntry(id, { ...entry, queue: [{ ...head, owner: null }, ...entry.queue.slice(1)] })
  }
}

/** The answer landed: nothing may speak for this card again. */
export function forgetPromptRequestSpoken(id: string): void {
  if (!entries.has(id)) return
  const timer = holdTimers.get(id)
  if (timer) clearTimeout(timer)
  holdTimers.delete(id)
  const next = new Map(entries)
  next.delete(id)
  entries = next
  notify()
}

export function resetPromptRequestSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  entries = new Map()
  notify()
}
