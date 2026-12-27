// What a screen reader hears when a message is pinned or unpinned
// (`PinAction.tsx`, the pinned lists). The pin glyph flips and a list row
// leaves, so success was silent; failure keeps its problem toast as the
// single spoken source. The message preview never enters this model.
//
// Lines live in this shared store, keyed by machine, thread, and message,
// not in one button. The same thread can show in two panes, and the
// transcript action and a pinned list can both be mounted. One announcer
// claims each line, a claimant leaving before delivery hands it to a
// remaining announcer, and a delivered line never repeats on return. A
// busy offer also claims the press itself, so a second pane mirrors the
// busy state instead of sending the same change again. Identical thread
// and message ids on different machines stay independent while announcers
// for both are mounted. A confirmed move continues the thread under a new
// id on the peer machine, so `rekeyMessagePinSpoken` moves pending lines
// to that identity and remembers a bounded alias: a press settling after
// the move still lands on the continued thread.

export interface MessagePinIdentity {
  machine: string
  thread: string
  message: string
}

export const messagePinSpokenId = (identity: MessagePinIdentity): string =>
  JSON.stringify([identity.machine, identity.thread, identity.message])

export function messagePinBusyLine(pinned: boolean): string {
  return pinned ? 'Pinning message.' : 'Unpinning message.'
}

export function messagePinResultLine(pinned: boolean): string {
  return pinned ? 'Message pinned.' : 'Message unpinned.'
}

export interface MessagePinSpokenEntry {
  identity: MessagePinIdentity
  line: string
  phase: 'busy' | 'result'
  pinned: boolean
  owner: string | null
  delivered: boolean
  attempt: number
}

/** Abandoned results cannot grow the store without bound. */
const MAX_ENTRIES = 32

/** The thread half of an identity, for confirmed-move rekeying. */
export interface MessagePinThreadIdentity {
  machine: string
  thread: string
}

let entries: ReadonlyMap<string, MessagePinSpokenEntry> = new Map()
let nextAttempt = 1
const registrations = new Map<string, MessagePinIdentity>()
/** Confirmed-move aliases, oldest first and capped: a press that settles
 * after its thread moved offers under the departed identity, and the alias
 * routes it to the continued thread instead of stranding it. */
const aliases = new Map<string, MessagePinThreadIdentity>()
const threadKey = (identity: MessagePinThreadIdentity): string =>
  JSON.stringify([identity.machine, identity.thread])

function resolveThread(identity: MessagePinThreadIdentity): MessagePinThreadIdentity {
  let current = identity
  const seen = new Set<string>()
  while (aliases.has(threadKey(current)) && !seen.has(threadKey(current))) {
    seen.add(threadKey(current))
    current = aliases.get(threadKey(current))!
  }
  return current
}

function resolveIdentity(identity: MessagePinIdentity): MessagePinIdentity {
  return { ...resolveThread(identity), message: identity.message }
}

function rememberAlias(from: MessagePinThreadIdentity, to: MessagePinThreadIdentity): void {
  if (threadKey(from) === threadKey(to)) return
  aliases.delete(threadKey(from))
  aliases.set(threadKey(from), to)
  while (aliases.size > MAX_ENTRIES) aliases.delete(aliases.keys().next().value!)
}
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const messagePinSpokenEntries = (): ReadonlyMap<string, MessagePinSpokenEntry> => entries
export const messagePinSpokenEntry = (id: string): MessagePinSpokenEntry | null => entries.get(id) ?? null
export function subscribeMessagePinSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(id: string, entry: MessagePinSpokenEntry): void {
  const next = new Map(entries)
  next.delete(id)
  next.set(id, entry)
  while (next.size > MAX_ENTRIES) {
    const evict = [...next].find(([, candidate]) => candidate.phase !== 'busy')?.[0]
    if (!evict) break
    next.delete(evict)
  }
  entries = next
  notify()
}

function deleteEntry(id: string): void {
  if (!entries.has(id)) return
  const next = new Map(entries)
  next.delete(id)
  entries = next
  notify()
}

/**
 * Claim the press and offer its busy line. Returns the attempt, or null
 * when the same change is already in flight in another pane or list.
 */
export function offerMessagePinBusy(rawIdentity: MessagePinIdentity, pinned: boolean): number | null {
  const identity = resolveIdentity(rawIdentity)
  const id = messagePinSpokenId(identity)
  const current = entries.get(id)
  if (current?.phase === 'busy') return null
  const attempt = nextAttempt++
  setEntry(id, {
    identity,
    line: messagePinBusyLine(pinned),
    phase: 'busy',
    pinned,
    owner: null,
    delivered: false,
    attempt,
  })
  return attempt
}

/** Offer the landed result. A stale settle cannot overwrite a newer press. */
export function offerMessagePinResult(rawIdentity: MessagePinIdentity, attempt: number): boolean {
  const identity = resolveIdentity(rawIdentity)
  const id = messagePinSpokenId(identity)
  const current = entries.get(id)
  if (!current || current.phase !== 'busy' || current.attempt !== attempt) return false
  setEntry(id, { ...current, line: messagePinResultLine(current.pinned), phase: 'result', owner: null, delivered: false })
  return true
}

/** The press failed: its toast speaks, so the busy line goes away. */
export function forgetMessagePinBusy(rawIdentity: MessagePinIdentity, attempt: number): void {
  const identity = resolveIdentity(rawIdentity)
  const id = messagePinSpokenId(identity)
  const current = entries.get(id)
  if (current?.phase === 'busy' && current.attempt === attempt) deleteEntry(id)
}

export type MessagePinSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** Claim the current line for a mounted announcer. Idempotent for the owner. */
export function claimMessagePinSpoken(id: string, instance: string): MessagePinSpokenClaim {
  const entry = entries.get(id)
  if (!entry) return 'none'
  if (entry.delivered) return 'delivered'
  if (entry.owner === instance) return 'pending'
  if (entry.owner) return 'other'
  setEntry(id, { ...entry, owner: instance })
  return 'pending'
}

/** Mark the line delivered. Only the owner of that attempt can. */
export function deliverMessagePinSpoken(id: string, attempt: number, instance: string): boolean {
  const entry = entries.get(id)
  if (!entry || entry.owner !== instance || entry.attempt !== attempt || entry.delivered) return false
  setEntry(id, { ...entry, delivered: true })
  return true
}

/** The claiming announcer left: a remaining one may take an undelivered line. */
export function releaseMessagePinSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  if (entry?.owner === instance && !entry.delivered) setEntry(id, { ...entry, owner: null })
}

/**
 * A delivered result has spoken once. Clearing it after a short hold (or
 * when its announcer leaves) keeps a later re-pin from inheriting a stale
 * busy state in a list row.
 */
export function forgetDeliveredMessagePinResult(id: string, attempt: number, instance: string): void {
  const entry = entries.get(id)
  if (entry?.phase === 'result' && entry.delivered && entry.attempt === attempt && entry.owner === instance) deleteEntry(id)
}

/**
 * A confirmed move: pending lines for the departed thread follow it to the
 * continued thread on the peer machine, under its new id, for the same
 * message. The alias is remembered even when nothing is pending, so a press
 * settling later under the departed identity still lands on the continued
 * entry. A delivered result already spoke once and never repeats there; a
 * newer entry already on the continued identity wins over the moved one.
 */
export function rekeyMessagePinSpoken(from: MessagePinThreadIdentity, to: MessagePinThreadIdentity): void {
  const source = resolveThread(from)
  const target = resolveThread(to)
  // A replayed confirmed move only refreshes the alias. The entry already
  // lives on the continued identity, and moving it again would reset its
  // claim owner mid-delivery.
  if (threadKey(source) === threadKey(target)) {
    rememberAlias(from, target)
    return
  }
  rememberAlias(from, target)
  if (threadKey(source) !== threadKey(from)) rememberAlias(source, target)
  const sources = new Set([threadKey(from), threadKey(source)])
  let next: Map<string, MessagePinSpokenEntry> | null = null
  for (const entry of entries.values()) {
    if (!sources.has(threadKey(entry.identity))) continue
    next ??= new Map(entries)
    next.delete(messagePinSpokenId(entry.identity))
    const moved: MessagePinIdentity = { ...target, message: entry.identity.message }
    if (entry.phase === 'result' && entry.delivered) continue
    if (next.has(messagePinSpokenId(moved))) continue
    next.set(messagePinSpokenId(moved), { ...entry, identity: moved, owner: null })
  }
  if (next) {
    entries = next
    notify()
  }
}

function migrateTo(identity: MessagePinIdentity): void {
  // A departed identity never steals its line back from the continued one.
  if (messagePinSpokenId(resolveIdentity(identity)) !== messagePinSpokenId(identity)) return
  const id = messagePinSpokenId(identity)
  if (entries.has(id)) return
  const old = [...entries.values()].find((entry) =>
    entry.identity.thread === identity.thread &&
    entry.identity.message === identity.message &&
    entry.identity.machine !== identity.machine &&
    ![...registrations.values()].some((registered) => messagePinSpokenId(registered) === messagePinSpokenId(entry.identity)))
  if (!old) return
  const next = new Map(entries)
  next.delete(messagePinSpokenId(old.identity))
  // A delivered result already spoke once; only a busy press or an
  // undelivered line needs to follow the thread.
  if (!(old.phase === 'result' && old.delivered)) next.set(id, { ...old, identity, owner: null })
  entries = next
  notify()
}

/** A mounted announcer for one identity. Returns its unregister. */
export function registerMessagePinAnnouncer(instance: string, identity: MessagePinIdentity): () => void {
  registrations.set(instance, identity)
  migrateTo(identity)
  return () => {
    if (registrations.get(instance) !== identity) return
    registrations.delete(instance)
    // The last announcer under the old machine left. A remaining announcer
    // for the same thread and message on the new machine inherits the line.
    for (const remaining of registrations.values()) {
      if (remaining.thread === identity.thread && remaining.message === identity.message) migrateTo(remaining)
    }
  }
}

export function resetMessagePinSpoken(): void {
  entries = new Map()
  nextAttempt = 1
  registrations.clear()
  aliases.clear()
  notify()
}
