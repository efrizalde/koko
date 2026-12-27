// What a screen reader hears from the macOS permission card (`Permission.tsx`).
// The title, meta line, choices, waiting hint, and failure were plain text,
// while the waiting and done rows mounted as their own live regions in every
// pane. One polite announcer per approval now speaks the phase line, the busy
// line for the press actually made, and the exact visible failure. The app
// bundle id and path stay browsable in the well and never enter this model.
//
// Lines queue in this shared store, keyed by the approval id, not in a card.
// The same thread can show in two panes, and local state would speak in both
// or repeat on return. One mounted card claims each line, a claimant leaving
// before delivery hands it to a remaining card, and a delivered line holds
// for a beat before the next line can clear it, so a fast phase change or
// failure cannot cut the previous line off. A press or phase change
// supersedes undelivered phase and busy lines, so answering before the
// question fills does not make the person hear it after acting. A busy offer
// also claims the press and mirrors it to every pane, so waiting controls
// disable instead of silently refusing a second press.

export interface PermissionAction {
  /** Stable press identity, so only its owner releases the claim. */
  key: string
  /** Visible label while this press is in flight. */
  busyLabel: string
  /** Spoken busy line, naming the press in plain words. */
  line: string
}

interface PermissionLine {
  id: number
  text: string
  kind: 'phase' | 'busy' | 'error'
  owner: string | null
  delivered: boolean
}

interface PermissionEntry {
  busy: PermissionAction | null
  error: string
  errorKind: 'press' | 'state' | null
  lastError: string
  lastPhase: string
  queue: PermissionLine[]
  nextLine: number
}

/** Abandoned cards cannot grow the store without bound. */
const MAX_ENTRIES = 32
/** A filled line stays long enough to be announced before the next clears it. */
export const PERMISSION_HOLD_MS = 600

let entries: ReadonlyMap<string, PermissionEntry> = new Map()
const listeners = new Set<() => void>()
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const notify = () => { for (const listener of listeners) listener() }

export const permissionSpokenEntries = (): ReadonlyMap<string, PermissionEntry> => entries
export function subscribePermissionSpoken(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setEntry(id: string, entry: PermissionEntry): void {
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

const emptyEntry = (): PermissionEntry => ({ busy: null, error: '', errorKind: null, lastError: '', lastPhase: '', queue: [], nextLine: 1 })

/** The press in flight for this card, in every pane showing it. */
export function permissionBusyAction(id: string): PermissionAction | null {
  return entries.get(id)?.busy ?? null
}

/** The visible press failure for this card, in every pane showing it. */
export function permissionError(id: string): string {
  return entries.get(id)?.error ?? ''
}

/**
 * Sync the card phase and any state-driven failure. The same phase syncing
 * from two panes speaks once. Returning to an earlier phase after another
 * phase speaks it again, including still off after a second check. A state
 * failure speaks once until it clears, so a progress error that stays
 * visible through a retry does not repeat behind the busy line.
 */
export function syncPermissionSpoken(id: string, phase: string, stateError: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  let queue = entry.queue
  let nextLine = entry.nextLine
  let error = entry.error
  let errorKind = entry.errorKind
  let lastError = entry.lastError
  let changed = false

  if (phase !== entry.lastPhase) {
    queue = queue.filter(line => line.delivered || line.kind === 'error')
    queue.push({ id: nextLine++, text: phase, kind: 'phase', owner: null, delivered: false })
    error = ''
    errorKind = null
    if (!stateError) lastError = ''
    changed = true
  }
  if (stateError && stateError !== lastError) {
    queue = [...queue, { id: nextLine++, text: stateError, kind: 'error', owner: null, delivered: false }]
    error = stateError
    errorKind = 'state'
    lastError = stateError
    changed = true
  } else if (!stateError) {
    if (lastError) { lastError = ''; changed = true }
    if (errorKind === 'state' && error) { error = ''; errorKind = null; changed = true }
  }
  if (changed) setEntry(id, { ...entry, error, errorKind, lastError, lastPhase: phase, queue, nextLine })
}

/**
 * Claim a press and offer its busy line. False when another press is already
 * in flight for this card, in either pane. The press supersedes undelivered
 * lines, since the person has already acted on them.
 */
export function offerPermissionBusy(id: string, action: PermissionAction): boolean {
  const entry = entries.get(id) ?? emptyEntry()
  if (entry.busy) return entry.busy.key === action.key
  const queue = entry.queue.filter(line => line.delivered)
  queue.push({ id: entry.nextLine, text: action.line, kind: 'busy', owner: null, delivered: false })
  setEntry(id, { ...entry, busy: action, error: '', errorKind: null, queue, nextLine: entry.nextLine + 1 })
  return true
}

/** Release only the press that claimed the card. */
export function releasePermissionBusy(id: string, key: string): void {
  const entry = entries.get(id)
  if (entry?.busy?.key === key) setEntry(id, { ...entry, busy: null })
}

/** Offer the exact visible press failure. A repeat failure is a fresh line. */
export function offerPermissionError(id: string, error: string): void {
  const entry = entries.get(id) ?? emptyEntry()
  const queue = [...entry.queue, { id: entry.nextLine, text: error, kind: 'error' as const, owner: null, delivered: false }]
  setEntry(id, { ...entry, busy: null, error, errorKind: 'press', lastError: error, queue, nextLine: entry.nextLine + 1 })
}

export type PermissionSpokenClaim = 'pending' | 'delivered' | 'other' | 'none'

/** The line at the head of the queue, for the hook's label key. */
export function permissionHead(id: string): { id: number; text: string } | null {
  const head = entries.get(id)?.queue[0]
  return head ? { id: head.id, text: head.text } : null
}

/** Claim the head line for a mounted card. Idempotent for the owner. */
export function claimPermissionSpoken(id: string, instance: string): PermissionSpokenClaim {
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
export function deliverPermissionSpoken(id: string, lineId: number, instance: string): boolean {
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
  }, PERMISSION_HOLD_MS)
  holdTimers.set(id, timer)
  return true
}

/** The claiming card left: a remaining card may take an undelivered line. */
export function releasePermissionSpoken(id: string, instance: string): void {
  const entry = entries.get(id)
  const head = entry?.queue[0]
  if (entry && head && !head.delivered && head.owner === instance) {
    setEntry(id, { ...entry, queue: [{ ...head, owner: null }, ...entry.queue.slice(1)] })
  }
}

export function resetPermissionSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  entries = new Map()
  notify()
}
