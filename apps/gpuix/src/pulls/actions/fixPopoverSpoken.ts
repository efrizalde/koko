// What a screen reader hears from the Fix with agent popover (#37).
// Sending pins the job and conversation at press, since the popover
// closes on success and the busy button spinner is decorative. The
// blocked and failure lines are the visible labels word for word.
// Idle stays silent.
export function fixPopoverSpoken(state: {
  sending: string | null
  error: string | null
  blocked: boolean
}): string {
  const line = state.error ?? state.sending ?? (state.blocked ? 'That conversation is busy. Choose another or wait for it to finish.' : '')
  const trimmed = line.trim()
  if (!trimmed) return ''
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

// A send outlives the popover that started it: switching job, run, or
// project unmounts the popover, and switching back mounts a fresh one.
// The in-flight state therefore lives here, keyed by the canonical
// repository key, run, and job, so member repositories with the same
// run and job ids stay independent, a remount stays busy and cannot
// send twice, a success that settles while nobody is looking does not
// yank navigation, and a failure that settles while away is still
// there on return.
export function fixPopoverSendIdentity(repo: string, runId: number, jobId: number): string {
  return JSON.stringify([repo, runId, jobId])
}

export type FixPopoverSendState = {
  busy: boolean
  sending: string | null
  error: string | null
  choice: string | 'new' | null
  owner: string | null
  mounted: ReadonlySet<string>
  completedThreadId: string | null
  applyTo: string | null
  errorSpeaker: string | null
}

const idle: FixPopoverSendState = {
  busy: false,
  sending: null,
  error: null,
  choice: null,
  owner: null,
  mounted: new Set(),
  completedThreadId: null,
  applyTo: null,
  errorSpeaker: null,
}

const sends = new Map<string, FixPopoverSendState>()
const listeners = new Set<() => void>()

function put(identity: string, state: FixPopoverSendState | null) {
  if (state) sends.set(identity, state)
  else sends.delete(identity)
  for (const listener of listeners) listener()
}

export function subscribeFixPopoverSend(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getFixPopoverSend(identity: string): FixPopoverSendState {
  return sends.get(identity) ?? idle
}

export function mountFixPopoverSend(identity: string, instance: string) {
  const state = getFixPopoverSend(identity)
  if (state.mounted.has(instance)) return
  put(identity, { ...state, mounted: new Set(state.mounted).add(instance) })
}

export function unmountFixPopoverSend(identity: string, instance: string) {
  const state = sends.get(identity)
  if (!state || !state.mounted.has(instance)) return
  const mounted = new Set(state.mounted)
  mounted.delete(instance)
  const remaining = [...mounted][0] ?? null
  // Ownership follows a popover that is still mounted. Otherwise the
  // remaining popover could show a failure it can never speak, or a
  // success it can never claim, and a later return could not take over.
  const applyTo = state.applyTo === instance ? remaining : state.applyTo
  const errorSpeaker = state.errorSpeaker === instance ? remaining : state.errorSpeaker
  // A pending send survives with nobody mounted. A settled failure or
  // an unclaimed success is dropped once the last popover that could
  // show it goes away, so returning later starts clean and a stale
  // success can never claim navigation then.
  put(identity, mounted.size === 0 && !state.busy ? null : { ...state, mounted, applyTo, errorSpeaker })
}

export function beginFixPopoverSend(identity: string, instance: string, sending: string, choice: string | 'new'): boolean {
  const state = getFixPopoverSend(identity)
  if (state.busy) return false
  put(identity, {
    ...state,
    busy: true,
    sending,
    error: null,
    choice,
    owner: instance,
    completedThreadId: null,
    applyTo: null,
    errorSpeaker: null,
  })
  return true
}

export function settleFixPopoverSend(identity: string, threadId: string) {
  const state = sends.get(identity)
  if (!state?.busy) return
  if (state.mounted.size === 0) {
    put(identity, null)
    return
  }
  const applyTo = state.owner && state.mounted.has(state.owner) ? state.owner : [...state.mounted][0]
  put(identity, { ...state, busy: false, sending: null, completedThreadId: threadId, applyTo })
}

export function failFixPopoverSend(identity: string, error: string) {
  const state = sends.get(identity)
  if (!state?.busy) return
  const errorSpeaker = state.owner && state.mounted.has(state.owner) ? state.owner : [...state.mounted][0] ?? null
  put(identity, { ...state, busy: false, sending: null, error, owner: null, errorSpeaker })
}

// Only the popover that was mounted when the send settled may claim
// the success, and only once.
export function claimFixPopoverSend(identity: string, instance: string): string | null {
  const state = sends.get(identity)
  if (!state?.completedThreadId || state.applyTo !== instance) return null
  put(identity, { ...idle, mounted: state.mounted })
  return state.completedThreadId
}

// A failure that settled while away gets its speaker on return, so the
// announcer transitions to the line instead of mounting with it.
export function claimFixPopoverErrorSpeaker(identity: string, instance: string) {
  const state = sends.get(identity)
  if (!state?.error || !state.mounted.has(instance)) return
  if (state.errorSpeaker && state.mounted.has(state.errorSpeaker)) return
  put(identity, { ...state, errorSpeaker: instance })
}

export function clearFixPopoverError(identity: string) {
  const state = sends.get(identity)
  if (!state?.error || state.busy) return
  put(identity, { ...state, error: null, errorSpeaker: null })
}
