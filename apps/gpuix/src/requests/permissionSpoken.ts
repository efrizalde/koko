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
  /** Stable action identity; the claim owner token is separate. */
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

export type PermissionBusyOwner =
  | { kind: 'direct'; token: string }
  | { kind: 'sync'; key: string }

interface PermissionEntry {
  busy: { action: PermissionAction; owner: PermissionBusyOwner } | null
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
  return entries.get(id)?.busy?.action ?? null
}

/** Whether the busy claim belongs to an actual press or the shared sending state. */
export function permissionBusyOwner(id: string): PermissionBusyOwner | null {
  return entries.get(id)?.busy?.owner ?? null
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

let nextPress = 1

function offerBusy(id: string, action: PermissionAction, owner: PermissionBusyOwner): void {
  const entry = entries.get(id) ?? emptyEntry()
  const queue = entry.queue.filter(line => line.delivered)
  queue.push({ id: entry.nextLine, text: action.line, kind: 'busy', owner: null, delivered: false })
  setEntry(id, { ...entry, busy: { action, owner }, error: '', errorKind: null, queue, nextLine: entry.nextLine + 1 })
}

/**
 * Claim one actual press and offer its busy line. Null when any press is
 * already in flight for this card, including the same action from another
 * pane or Escape beside its button. Only the returned owner token releases
 * the claim. The press supersedes undelivered lines, since the person has
 * already acted on them.
 */
export function claimPermissionPress(id: string, action: PermissionAction): PermissionBusyOwner | null {
  if (entries.get(id)?.busy) return null
  const owner: PermissionBusyOwner = { kind: 'direct', token: `press-${nextPress++}` }
  offerBusy(id, action, owner)
  return owner
}

/**
 * Mirror a choice row's shared sending state into the busy claim. Both
 * panes run this effect for the one press `useChoices` already claimed, so
 * syncing the same action is idempotent and never counts as another press.
 * The decline note is claimed directly before it sets that shared sending
 * state, so its sync transfers ownership: the direct press settling cannot
 * clear busy while the sending row is still shown, and Escape stays refused
 * until the sending state clears. A direct granted press that flips the
 * phase does not transfer, so a later row sync cannot release it early.
 */
export function syncPermissionBusy(id: string, action: PermissionAction, transferDirect = false): boolean {
  const entry = entries.get(id)
  const busy = entry?.busy
  if (busy) {
    if (busy.action.key !== action.key) return false
    if (busy.owner.kind === 'direct' && transferDirect && entry) {
      setEntry(id, { ...entry, busy: { action: busy.action, owner: { kind: 'sync', key: action.key } } })
    }
    return true
  }
  offerBusy(id, action, { kind: 'sync', key: action.key })
  return true
}

const sameOwner = (a: PermissionBusyOwner, b: PermissionBusyOwner): boolean =>
  a.kind === 'direct' && b.kind === 'direct' ? a.token === b.token : a.kind === 'sync' && b.kind === 'sync' && a.key === b.key

/** Release only the press or sync that owns the claim. */
export function releasePermissionBusy(id: string, owner: PermissionBusyOwner): void {
  const entry = entries.get(id)
  if (entry?.busy && sameOwner(entry.busy.owner, owner)) setEntry(id, { ...entry, busy: null })
}

/** The shared sending state for this action cleared. */
export function releasePermissionSyncBusy(id: string, key: string): void {
  releasePermissionBusy(id, { kind: 'sync', key })
}

/**
 * Offer the exact visible press failure. A repeat failure is a fresh line.
 * Only the owning press clears its busy claim: a refused press reporting
 * that another action is running leaves that action claimed.
 */
export function offerPermissionError(id: string, error: string, owner?: PermissionBusyOwner): void {
  const entry = entries.get(id) ?? emptyEntry()
  const queue = [...entry.queue, { id: entry.nextLine, text: error, kind: 'error' as const, owner: null, delivered: false }]
  const busy = owner && entry.busy && sameOwner(entry.busy.owner, owner) ? null : entry.busy
  setEntry(id, { ...entry, busy, error, errorKind: 'press', lastError: error, queue, nextLine: entry.nextLine + 1 })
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
