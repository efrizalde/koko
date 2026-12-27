// Spoken results for a visual that asks. The bar under the figure, the viewer bar, and the stub above the
// composer are three mounts of one ask, so lines queue in a shared store keyed by machine, thread, and
// visual: one mount claims each line, a claimant leaving before delivery hands it to a remaining mount, and
// a delivered line holds before the next one clears it. The figure itself never speaks; only the ask, the
// drafted choice the reader made, the sending line, the exact failure, and the receipt do.

export type VisualAnswerLineKind = 'ask' | 'draft' | 'late' | 'busy' | 'error' | 'receipt'
export interface VisualAnswerLine { id: number; kind: VisualAnswerLineKind; text: string }

interface Entry {
  queue: VisualAnswerLine[]
  owner: string | null
  /** The ask was seen live in this session, so its receipt may speak. A historical receipt stays silent. */
  seen: boolean
  receiptDone: boolean
}

const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
let version = 0
let nextId = 1
const changed = () => { version++; for (const l of listeners) l() }
export const subscribeVisualAnswerSpoken = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l) } }
export const visualAnswerSpokenVersion = () => version

const entryFor = (key: string): Entry => {
  let entry = entries.get(key)
  if (!entry) {
    entry = { queue: [], owner: null, seen: false, receiptDone: false }
    entries.set(key, entry)
    if (entries.size > 32) for (const old of entries.keys()) { if (old !== key) { entries.delete(old); break } }
  }
  return entry
}

/** Queue a line. Ask and receipt speak once per visual; a draft replaces an undelivered draft or ask, so
 *  rapid adjustments coalesce to the latest choice; busy, error, and receipt supersede an undelivered ask
 *  or draft, so answering before the ask fills silences it. Repeat busy and error lines are fresh. */
export function offerVisualAnswerLine(key: string, kind: VisualAnswerLineKind, text: string) {
  const entry = entryFor(key)
  if (kind !== 'receipt') entry.seen = true
  if (kind === 'ask') {
    if (entry.queue.some(line => line.kind === 'ask') || entry.receiptDone) return
    // A draft, busy, error, or receipt already queued is newer news than the ask.
    if (entry.queue.length) return
  }
  if (kind === 'receipt') {
    if (!entry.seen || entry.receiptDone) return
    entry.receiptDone = true
  }
  if (kind === 'draft' || kind === 'late') {
    entry.queue = entry.queue.filter(line => line.kind !== 'draft' && line.kind !== 'late' && line.kind !== 'ask')
    if (entry.queue.some(line => line.kind === 'busy' || line.kind === 'error' || line.kind === 'receipt')) return
  }
  if (kind === 'busy' || kind === 'error' || kind === 'receipt')
    entry.queue = entry.queue.filter(line => line.kind !== 'ask' && line.kind !== 'draft' && line.kind !== 'late')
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
