// What a screen reader hears from the Tidy notes card (#37). Starting
// only swapped the primary button to a busy spinner, snoozing only
// disabled both buttons, and a failure landed as a plain label, so the
// pinned busy line and the visible failure speak here. Success leaves
// the card, so the busy line is its last word. Idle stays silent.
import type { TidyOffer } from '../../../../packages/koko-client/src/types.ts'

export type TidyNotesAction = 'start' | 'snooze'

export function tidyNotesBusyLine(action: TidyNotesAction, count: number): string {
  const notes = `${count} ${count === 1 ? 'note' : 'notes'}`
  return action === 'start' ? `Starting tidy for ${notes}.` : `Snoozing the tidy offer for ${notes}.`
}

export function tidyNotesSpoken(error: string | null, busyLine: string | null): string {
  const line = (error ?? busyLine ?? '').trim()
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}

export function tidyOfferFingerprint(stale: readonly string[]): string {
  return [...stale].sort().join('\0')
}

// An action outlives the card that started it: a request can take its
// place, the reader can switch thread, and the same project can show
// in two panes. The in-flight state therefore lives here, keyed by
// machine and project, so a remount stays busy and cannot act twice, only the
// pane that pressed speaks the busy line, a failure that settles
// while away is still there on return, and a success that settles
// while away is applied once to the same offer instead of leaving a
// stale card able to start again.
export function tidyNotesKey(machineId: string | undefined, projectId: string): string {
  return JSON.stringify([machineId ?? null, projectId])
}

export type TidyNotesState = {
  busy: TidyNotesAction | null
  busyLine: string | null
  error: string | null
  owner: string | null
  speaker: string | null
  mounted: ReadonlySet<string>
  fingerprint: string | null
  generation: number
  completed: {
    action: TidyNotesAction
    fingerprint: string
    offer: TidyOffer | null
    applyTo: ReadonlySet<string>
  } | null
}

const idle: TidyNotesState = {
  busy: null,
  busyLine: null,
  error: null,
  owner: null,
  speaker: null,
  mounted: new Set(),
  fingerprint: null,
  generation: 0,
  completed: null,
}

const actions = new Map<string, TidyNotesState>()
const listeners = new Set<() => void>()

function put(identity: string, state: TidyNotesState | null) {
  if (state) actions.set(identity, state)
  else actions.delete(identity)
  for (const listener of listeners) listener()
}

export function subscribeTidyNotes(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getTidyNotesState(identity: string): TidyNotesState {
  return actions.get(identity) ?? idle
}

export function mountTidyNotes(identity: string, instance: string) {
  const state = getTidyNotesState(identity)
  if (state.mounted.has(instance)) return
  const completed = state.completed && !state.completed.applyTo.has(instance)
    ? { ...state.completed, applyTo: new Set(state.completed.applyTo).add(instance) }
    : state.completed
  put(identity, { ...state, mounted: new Set(state.mounted).add(instance), completed })
}

export function unmountTidyNotes(identity: string, instance: string) {
  const state = actions.get(identity)
  if (!state || !state.mounted.has(instance)) return
  const mounted = new Set(state.mounted)
  mounted.delete(instance)
  if (mounted.size === 0 && !state.busy && !state.error && !state.completed) {
    put(identity, null)
    return
  }
  const applyTo = state.completed ? new Set(state.completed.applyTo) : null
  const acknowledged = applyTo?.delete(instance) ?? false
  put(identity, {
    ...state,
    mounted,
    speaker: state.error && state.speaker === instance ? [...mounted][0] ?? null : state.speaker,
    completed: state.completed && applyTo
      ? acknowledged && applyTo.size === 0
        ? null
        : { ...state.completed, applyTo }
      : state.completed,
  })
}

export function beginTidyNotes(
  identity: string,
  instance: string,
  action: TidyNotesAction,
  count: number,
  fingerprint: string,
): number | null {
  const state = getTidyNotesState(identity)
  if (state.busy || state.completed) return null
  const generation = state.generation + 1
  put(identity, {
    ...state,
    busy: action,
    busyLine: tidyNotesBusyLine(action, count),
    error: null,
    owner: instance,
    speaker: instance,
    fingerprint,
    generation,
    completed: state.completed,
  })
  return generation
}

export function settleTidyNotes(identity: string, generation: number, offer: TidyOffer | null) {
  const state = actions.get(identity)
  if (!state?.busy || state.generation !== generation || !state.fingerprint) return
  const applyTo = new Set(state.mounted)
  put(identity, {
    ...state,
    busy: null,
    busyLine: null,
    owner: null,
    speaker: null,
    completed: { action: state.busy, fingerprint: state.fingerprint, offer, applyTo },
  })
}

export function failTidyNotes(identity: string, generation: number, error: string) {
  const state = actions.get(identity)
  if (!state?.busy || state.generation !== generation) return
  const speaker = state.owner && state.mounted.has(state.owner) ? state.owner : [...state.mounted][0] ?? null
  put(identity, { ...state, busy: null, busyLine: null, error, owner: null, speaker })
}

// A failure that settled while away gets its speaker on return, so
// the announcer transitions to the line instead of mounting with it.
export function claimTidyNotesErrorSpeaker(identity: string, instance: string) {
  const state = actions.get(identity)
  if (!state?.error || state.speaker || !state.mounted.has(instance)) return
  put(identity, { ...state, speaker: instance })
}

// Every mounted card applies a settled success to its own offer
// state, and only to the offer that was acted on. The tombstone
// stays until each one has claimed or acknowledged a newer offer,
// so a stale pane cannot act again after another pane applied it.
export function claimTidyNotesCompleted(
  identity: string,
  instance: string,
  fingerprint: string,
): { action: TidyNotesAction; offer: TidyOffer | null } | null {
  const state = actions.get(identity)
  if (!state?.completed || !state.completed.applyTo.has(instance)) return null
  const completed = state.completed
  const applyTo = new Set(completed.applyTo)
  applyTo.delete(instance)
  put(identity, {
    ...state,
    fingerprint: applyTo.size === 0 ? null : state.fingerprint,
    completed: applyTo.size === 0 ? null : { ...completed, applyTo },
  })
  return completed.fingerprint === fingerprint ? { action: completed.action, offer: completed.offer } : null
}

// The daemon no longer offers the card, so a retained failure or
// success has nothing left to land on.
export function clearTidyNotesResult(identity: string) {
  const state = actions.get(identity)
  if (!state || state.busy || (!state.error && !state.completed)) return
  if (state.mounted.size === 0) put(identity, null)
  else put(identity, { ...state, error: null, speaker: null })
}
