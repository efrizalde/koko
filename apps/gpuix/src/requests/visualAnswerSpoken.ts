// Spoken results for a visual that asks. The bar under the figure, the viewer bar, and the stub above the
// composer are three mounts of one ask, so lines queue in a shared store keyed by machine, thread, and
// visual: one mount claims each line, a claimant leaving before delivery hands it to a remaining mount, and
// a delivered line holds before the next one clears it. The figure itself never speaks; only the ask, the
// drafted choice the reader made, the sending line, the exact failure, and the receipt do.

export type VisualAnswerLineKind = 'ask' | 'draft' | 'late' | 'busy' | 'error' | 'timeout' | 'receipt'
export interface VisualAnswerLine { id: number; kind: VisualAnswerLineKind; text: string }

interface Entry {
  queue: VisualAnswerLine[]
  owner: string | null
  /** The ask was seen live in this session, so its receipt may speak. A historical receipt stays silent. */
  seen: boolean
  /** The ask, the timeout, and the final receipt each speak once, however often a mount returns. */
  askDone: boolean
  timeoutDone: boolean
  receiptDone: boolean
  /** The last late line offered, so a returning mount does not repeat it. Clearing the draft resets it. */
  lateText: string | null
}

const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
let version = 0
let nextId = 1
const changed = () => { version++; for (const l of listeners) l() }
export const subscribeVisualAnswerSpoken = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const visualAnswerSpokenVersion = () => version

/** A live entry still owes speech: lines queued, or a seen ask whose receipt has not spoken. Only idle
 *  entries make room, so historical receipts scrolling past never evict a live ask. */
const live = (entry: Entry) => entry.queue.length > 0 || (entry.seen && !entry.receiptDone)

const entryFor = (key: string): Entry => {
  let entry = entries.get(key)
  if (!entry) {
    entry = { queue: [], owner: null, seen: false, askDone: false, timeoutDone: false, receiptDone: false, lateText: null }
    entries.set(key, entry)
    while (entries.size > 32) {
      const old = [...entries].find(([k, e]) => k !== key && !live(e))?.[0]
      if (!old) break
      entries.delete(old)
    }
  }
  return entry
}

/** Queue a line. Ask, timeout, and receipt speak once per visual; a draft replaces an undelivered draft,
 *  late line, or ask, so rapid adjustments coalesce to the latest choice, and it queues behind a busy or
 *  failure line still holding instead of dropping. Busy and receipt supersede an undelivered ask, draft,
 *  or late line, so answering before the ask fills silences it. A failure keeps a draft, late, or timeout
 *  line behind it. The timeout is not final: it queues behind a late clear line and never burns the
 *  receipt, so a late choice sent as a message still speaks its result. Repeat busy and error lines are
 *  fresh. A receipt or timeout for a visual never seen live creates no entry. */
export function offerVisualAnswerLine(key: string, kind: VisualAnswerLineKind, text: string) {
  if (kind === 'receipt' || kind === 'timeout') {
    const entry = entries.get(key)
    if (!entry?.seen || entry.receiptDone) return
    if (kind === 'timeout') { if (entry.timeoutDone) return; entry.timeoutDone = true }
    else entry.receiptDone = true
    entry.queue = entry.queue.filter(line => kind === 'timeout'
      ? line.kind !== 'ask'
      : line.kind === 'busy' || line.kind === 'error')
    entry.queue.push({ id: nextId++, kind, text })
    changed()
    return
  }
  const entry = entryFor(key)
  entry.seen = true
  if (kind === 'ask') {
    if (entry.askDone || entry.receiptDone) return
    entry.askDone = true
    // A draft, busy, error, or receipt already queued is newer news than the ask.
    if (entry.queue.length) return
  }
  if (kind === 'draft') entry.lateText = null
  if (kind === 'late') {
    if (entry.lateText === text) return
    entry.lateText = text
  }
  if (kind === 'draft' || kind === 'late') {
    entry.queue = entry.queue.filter(line => line.kind !== 'draft' && line.kind !== 'late' && line.kind !== 'ask')
    if (entry.queue.some(line => line.kind === 'receipt')) return
  }
  if (kind === 'busy')
    entry.queue = entry.queue.filter(line => line.kind === 'busy' || line.kind === 'error' || line.kind === 'timeout')
  if (kind === 'error') {
    const after = entry.queue.filter(line => line.kind === 'draft' || line.kind === 'late' || line.kind === 'timeout')
    entry.queue = entry.queue.filter(line => line.kind === 'busy' || line.kind === 'error')
    entry.queue.push({ id: nextId++, kind, text }, ...after)
    changed()
    return
  }
  entry.queue.push({ id: nextId++, kind, text })
  changed()
}

/** The head line for this claimant, claiming it when no mount owns it. Other mounts read null. */
export function claimVisualAnswerLine(key: string, claimant: string): VisualAnswerLine | null {
  const entry = entries.get(key)
  if (!entry?.queue.length) return null
  if (entry.owner && entry.owner !== claimant) return null
  entry.owner = claimant
  return entry.queue[0]
}

/** A claimant leaving releases an undelivered head for a remaining mount. A delivered head advances at
 *  once: it already filled in the leaving mount, and the next line fills in a different live region. */
export function releaseVisualAnswerClaim(key: string, claimant: string, deliveredId: number | null) {
  const entry = entries.get(key)
  if (!entry || entry.owner !== claimant) return
  if (deliveredId !== null && entry.queue[0]?.id === deliveredId) entry.queue.shift()
  entry.owner = null
  changed()
}

/** The hold expired: drop the delivered head and free the claim for the next line. */
export function advanceVisualAnswerLine(key: string, lineId: number) {
  const entry = entries.get(key)
  if (!entry || entry.queue[0]?.id !== lineId) return
  entry.queue.shift()
  entry.owner = null
  changed()
}

// ---- one press claim for Send and Skip, so neither races itself or the other ----

const presses = new Map<string, 'sending' | 'skipping' | 'error'>()
export const visualAnswerPressState = (identity: string): 'idle' | 'sending' | 'skipping' | 'error' => presses.get(identity) ?? 'idle'
/** Claim the press for this machine, thread, and visual. False while a send or skip is already running;
 *  a failed press may claim again. The pressed action mirrors in every mount. */
export function claimVisualAnswerPress(identity: string, press: 'send' | 'skip'): boolean {
  const state = presses.get(identity)
  if (state === 'sending' || state === 'skipping') return false
  presses.set(identity, press === 'skip' ? 'skipping' : 'sending')
  return true
}
export function finishVisualAnswerPress(identity: string) { presses.delete(identity) }
export function failVisualAnswerPress(identity: string) { presses.set(identity, 'error') }
export function clearVisualAnswerPressError(identity: string) { if (presses.get(identity) === 'error') presses.delete(identity) }
