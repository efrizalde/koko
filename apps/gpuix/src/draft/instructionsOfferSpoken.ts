// What a screen reader hears from the shared instructions offer
// (`InstructionsOffer.tsx`). The card is a plain region, its error is a
// plain label, and the created confirmation leaves by itself, so the offer,
// a failed create, and a landed create all used to pass in silence. The
// busy button keeps its spinner as the single busy source. Preview file
// contents never speak, they stay browsable in the card.
//
// Lines queue in this shared store by project, not in one card. The same
// group can show on two new chat panes, and local state would speak in
// both, lose a result that settles while away, or repeat on return. One
// mounted surface claims the oldest line for its project, a claimant
// leaving or hiding before delivery hands it to a remaining surface, and
// a delivered line never repeats. Starting a create supersedes the offer
// line, dismissing the offer suppresses it in every pane, hiding after a
// failure or dismissing the confirmation suppresses
// that result, and each retry is a fresh attempt so the same failure
// speaks again. Delivery holds the queue briefly: filling and advancing
// in the same tick would clear the live region before a screen reader can
// announce it.
import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'

export const instructionsOfferLine = (title: string, body: string): string => `${title} ${body}`

export const instructionsOfferEventId = (projectId: string, missing: readonly string[]): string =>
  `offer:${projectId}:${missing.join(',')}`

export const instructionsFailureEventId = (projectId: string, attempt: number): string =>
  `failure:${projectId}:${attempt}`

export const instructionsDoneEventId = (projectId: string, attempt: number): string =>
  `done:${projectId}:${attempt}`

export interface InstructionsSpokenEvent {
  id: string
  projectId: string
  line: string
}

interface InstructionsSpokenEntry extends InstructionsSpokenEvent {
  owner: string | null
  delivered: boolean
  suppressed: boolean
  holdUntil: number
}

export interface InstructionsAction {
  attempt: number
  phase: 'busy' | 'failed' | 'done'
  error?: string
  files?: string[]
  doneDismissed?: boolean
}

interface InstructionsOfferState {
  entries: ReadonlyMap<string, InstructionsSpokenEntry>
  actions: ReadonlyMap<string, InstructionsAction>
  attempts: ReadonlyMap<string, number>
}

/** How long a filled line stays at the head before the next one clears it. */
export const INSTRUCTIONS_SPOKEN_HOLD_MS = 600
const MAX_ENTRIES = 64

let state: InstructionsOfferState = { entries: new Map(), actions: new Map(), attempts: new Map() }
const holdTimers = new Map<string, ReturnType<typeof setTimeout>>()
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

export const instructionsOfferSnapshot = (): InstructionsOfferState => state
export function subscribeInstructionsOffer(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function setState(patch: Partial<InstructionsOfferState>): void {
  state = { ...state, ...patch }
  notify()
}

function setEntry(id: string, entry: InstructionsSpokenEntry): void {
  setState({ entries: new Map(state.entries).set(id, entry) })
}

function trimEntries(entries: Map<string, InstructionsSpokenEntry>): void {
  if (entries.size <= MAX_ENTRIES) return
  for (const [id, entry] of entries) {
    if (entries.size <= MAX_ENTRIES) break
    if (entry.suppressed || (entry.delivered && entry.holdUntil <= Date.now())) {
      const timer = holdTimers.get(id)
      if (timer) clearTimeout(timer)
      holdTimers.delete(id)
      entries.delete(id)
    }
  }
}

/** Queue a line once. A pending line follows updated words, a delivered or suppressed one stays settled. */
export function queueInstructionsSpoken(event: InstructionsSpokenEvent): void {
  const entry = state.entries.get(event.id)
  if (entry) {
    if (!entry.delivered && !entry.suppressed && entry.line !== event.line) {
      setEntry(event.id, { ...entry, line: event.line })
    }
    return
  }
  const entries = new Map(state.entries)
  if (event.id.startsWith('offer:')) {
    for (const [id, pending] of entries) {
      if (pending.projectId === event.projectId && id.startsWith('offer:') && id !== event.id && !pending.delivered && !pending.suppressed) {
        entries.set(id, { ...pending, owner: null, suppressed: true, holdUntil: 0 })
      }
    }
  }
  entries.set(event.id, { ...event, owner: null, delivered: false, suppressed: false, holdUntil: 0 })
  trimEntries(entries)
  setState({ entries })
}

/** The oldest line for one project still waiting, or holding after delivery. */
export function instructionsSpokenHead(projectId: string, now = Date.now()): InstructionsSpokenEvent | null {
  for (const entry of state.entries.values()) {
    if (entry.projectId !== projectId || entry.suppressed) continue
    if (!entry.delivered || entry.holdUntil > now) return { id: entry.id, projectId: entry.projectId, line: entry.line }
  }
  return null
}

export type InstructionsSpokenClaim = 'pending' | 'delivered' | 'other'

/** Claim one line for a mounted surface. Idempotent for the owner. */
export function claimInstructionsSpoken(id: string, line: string, instance: string): InstructionsSpokenClaim {
  const entry = state.entries.get(id)
  if (!entry || entry.suppressed) return 'other'
  if (entry.owner === instance) return entry.delivered ? 'delivered' : 'pending'
  if (!entry.owner && !entry.delivered) {
    setEntry(id, { ...entry, line, owner: instance })
    return 'pending'
  }
  return 'other'
}

/** Mark the line delivered and hold the queue. Only the owner can. */
export function deliverInstructionsSpoken(id: string, line: string, instance: string, now = Date.now()): boolean {
  const entry = state.entries.get(id)
  if (!entry || entry.owner !== instance || entry.line !== line || entry.delivered || entry.suppressed) return false
  const holdUntil = now + INSTRUCTIONS_SPOKEN_HOLD_MS
  setEntry(id, { ...entry, delivered: true, holdUntil })
  const timer = setTimeout(() => {
    holdTimers.delete(id)
    const current = state.entries.get(id)
    if (current?.delivered && current.holdUntil === holdUntil) setEntry(id, { ...current, holdUntil: 0 })
  }, INSTRUCTIONS_SPOKEN_HOLD_MS)
  holdTimers.set(id, timer)
  return true
}

/** A surface leaving or hiding before delivery hands the line to a remaining surface. */
export function releaseInstructionsSpoken(id: string, instance: string): void {
  const entry = state.entries.get(id)
  if (!entry || entry.owner !== instance || entry.delivered) return
  setEntry(id, { ...entry, owner: null })
}

/**
 * Dismissing the offer for the project suppresses its line in every pane.
 * The other pane still shows the card until the dismissed flag lands, and
 * releasing the claim alone would let it speak the offer the person just
 * dismissed. A tombstone for the current missing set also stops a pane
 * that queues the offer only after the dismiss.
 */
export function dismissInstructionsOffer(projectId: string, missing: readonly string[]): void {
  const entries = new Map(state.entries)
  let changed = false
  for (const [id, entry] of entries) {
    if (entry.projectId === projectId && id.startsWith('offer:') && !entry.suppressed) {
      const timer = holdTimers.get(id)
      if (timer) clearTimeout(timer)
      holdTimers.delete(id)
      entries.set(id, { ...entry, owner: null, suppressed: true, holdUntil: 0 })
      changed = true
    }
  }
  if (missing.length) {
    const id = instructionsOfferEventId(projectId, missing)
    if (!entries.has(id)) {
      entries.set(id, { id, projectId, line: '', owner: null, delivered: false, suppressed: true, holdUntil: 0 })
      changed = true
    }
  }
  if (changed) {
    trimEntries(entries)
    setState({ entries })
  }
}

/** A superseded or dismissed line speaks nothing, and queueing it again stays silent. */
export function suppressInstructionsSpoken(id: string): void {
  const entry = state.entries.get(id)
  if (!entry || entry.suppressed) return
  const timer = holdTimers.get(id)
  if (timer) clearTimeout(timer)
  holdTimers.delete(id)
  setEntry(id, { ...entry, owner: null, suppressed: true, holdUntil: 0 })
}

/**
 * The files are all there now, so a settled offer is forgotten once its
 * hold has passed. If a file is removed later, the fresh offer can speak.
 */
export function clearSettledInstructionsOffers(projectId: string, now = Date.now()): void {
  const entries = new Map(state.entries)
  let changed = false
  for (const [id, entry] of entries) {
    if (entry.projectId === projectId && id.startsWith('offer:') && (entry.suppressed || (entry.delivered && entry.holdUntil <= now))) {
      entries.delete(id)
      changed = true
    }
  }
  if (changed) setState({ entries })
}

export const instructionsAction = (projectId: string): InstructionsAction | null =>
  state.actions.get(projectId) ?? null

function setAction(projectId: string, action: InstructionsAction | null): void {
  const actions = new Map(state.actions)
  if (action) actions.set(projectId, action)
  else actions.delete(projectId)
  setState({ actions })
}

/**
 * Start one create for a project. A second pane pressing while it runs
 * gets null and shows the same busy state instead of creating twice.
 */
export function beginInstructionsCreate(projectId: string): number | null {
  if (state.actions.get(projectId)?.phase === 'busy') return null
  const attempt = (state.attempts.get(projectId) ?? 0) + 1
  const entries = new Map(state.entries)
  for (const [id, entry] of entries) {
    if (entry.projectId === projectId && (id.startsWith('offer:') || id.startsWith('failure:')) && !entry.suppressed && !entry.delivered) {
      entries.set(id, { ...entry, owner: null, suppressed: true, holdUntil: 0 })
    }
  }
  const actions = new Map(state.actions).set(projectId, { attempt, phase: 'busy' })
  const attempts = new Map(state.attempts).set(projectId, attempt)
  setState({ entries, actions, attempts })
  return attempt
}

export function failInstructionsCreate(projectId: string, attempt: number, error: string): void {
  const action = state.actions.get(projectId)
  if (!action || action.attempt !== attempt || action.phase !== 'busy') return
  setAction(projectId, { attempt, phase: 'failed', error })
  queueInstructionsSpoken({ id: instructionsFailureEventId(projectId, attempt), projectId, line: error })
}

export function finishInstructionsCreate(projectId: string, attempt: number, files: readonly string[], line: string): void {
  const action = state.actions.get(projectId)
  if (!action || action.attempt !== attempt || action.phase !== 'busy') return
  setAction(projectId, { attempt, phase: 'done', files: [...files] })
  queueInstructionsSpoken({ id: instructionsDoneEventId(projectId, attempt), projectId, line })
}

/** The machine changed under a running create: forget the busy state, claim no result. */
export function abandonInstructionsCreate(projectId: string, attempt: number): void {
  const action = state.actions.get(projectId)
  if (!action || action.attempt !== attempt || action.phase !== 'busy') return
  setAction(projectId, null)
}

/** Hiding after a failure clears it and suppresses its undelivered line. A running create keeps going. */
export function clearFailedInstructionsCreate(projectId: string): void {
  const action = state.actions.get(projectId)
  if (!action || action.phase !== 'failed') return
  suppressInstructionsSpoken(instructionsFailureEventId(projectId, action.attempt))
  setAction(projectId, null)
}

/** Dismissing the confirmation hides it everywhere and suppresses its undelivered line. */
export function dismissInstructionsDone(projectId: string): void {
  const action = state.actions.get(projectId)
  if (!action || action.phase !== 'done' || action.doneDismissed) return
  suppressInstructionsSpoken(instructionsDoneEventId(projectId, action.attempt))
  setAction(projectId, { ...action, doneDismissed: true })
}

/** The confirmation is gone and the files are there: forget the action, keep the attempt count. */
export function clearDismissedInstructionsDone(projectId: string): void {
  const action = state.actions.get(projectId)
  if (!action || action.phase !== 'done' || !action.doneDismissed) return
  setAction(projectId, null)
}

/** Tests only: start from no claims, actions, or attempts. */
export function resetInstructionsOfferSpoken(): void {
  for (const timer of holdTimers.values()) clearTimeout(timer)
  holdTimers.clear()
  state = { entries: new Map(), actions: new Map(), attempts: new Map() }
  notify()
}

interface InstructionsLabel { id: string; line: string }

/**
 * The spoken label for one mounted offer surface: empty until this surface
 * claims the oldest line for its project and the fill lands, empty in
 * every other pane showing the same group. `silence` releases the claim
 * at once, so hiding before the fill cannot speak from the exit.
 */
export function useInstructionsOfferSpoken(projectId: string | null, active: boolean): { spoken: string; silence: () => void; snapshot: InstructionsOfferState } {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeInstructionsOffer, instructionsOfferSnapshot, instructionsOfferSnapshot)
  const [label, setLabel] = useState<InstructionsLabel | null>(null)
  const claimed = useRef<string | null>(null)
  const head = active && projectId ? instructionsSpokenHead(projectId) : null
  const headId = head?.id ?? null
  const headLine = head?.line ?? ''
  const labelLive = !!label && label.id === headId

  const silence = useCallback(() => {
    if (claimed.current) releaseInstructionsSpoken(claimed.current, instance)
    claimed.current = null
    setLabel(null)
  }, [instance])

  useEffect(() => {
    if (claimed.current && claimed.current !== headId) {
      releaseInstructionsSpoken(claimed.current, instance)
      claimed.current = null
    }
    if (!headId) {
      if (!labelLive) setLabel(null)
      return
    }
    const claim = claimInstructionsSpoken(headId, headLine, instance)
    if (claim !== 'pending') {
      if (!labelLive) setLabel(null)
      return
    }
    claimed.current = headId
    // Clear a previous line first: a retry often speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(current => (current?.id === headId ? current : null))
    const timer = setTimeout(() => {
      if (deliverInstructionsSpoken(headId, headLine, instance)) setLabel({ id: headId, line: headLine })
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another surface claims, releases, or
    // delivers, so a remaining surface picks the line up.
  }, [headId, headLine, instance, snapshot, labelLive])

  useEffect(() => () => {
    if (claimed.current) releaseInstructionsSpoken(claimed.current, instance)
  }, [instance])

  return { spoken: labelLive ? label!.line : '', silence, snapshot }
}

export function useInstructionsAction(projectId: string | null): InstructionsAction | null {
  const snapshot = useSyncExternalStore(subscribeInstructionsOffer, instructionsOfferSnapshot, instructionsOfferSnapshot)
  return projectId ? snapshot.actions.get(projectId) ?? null : null
}
