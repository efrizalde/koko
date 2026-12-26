// What a screen reader hears from the armed next-turn pick row
// (`ArmedSwitch.tsx`, #37). Cancel only disabled itself while the
// daemon call ran, and a failure replaced the row label with a plain
// line, so the busy line and the visible failure speak here. Success
// removes the row, so the busy line is its last word. Idle stays
// silent, and the executing spinner keeps its own status line.
import type { SessionTarget, Thread, ThreadId } from '../../../../packages/koko-client/src/types.ts'

export const ARMED_SWITCH_CANCELING_LINE = 'Canceling the next-message pick.'
export const ARMED_SWITCH_CANCEL_ERROR = 'Could not cancel that pick. Try again.'

export function armedSwitchScope(machineId: string | undefined, threadId: ThreadId): string {
  return `${machineId ?? ''}\0${threadId}`
}

function pickKey(provider: SessionTarget['provider'], model: string | null | undefined, effort: string | null | undefined): string {
  return [provider.kind, provider.instance, model ?? '', effort ?? ''].join('\0')
}

export function armedSwitchIdentity(
  thread: Pick<Thread, 'provider' | 'model' | 'effort'>,
  target: SessionTarget,
  armedSwitchId: string | null | undefined,
): string {
  return [
    pickKey(thread.provider, thread.model, thread.effort),
    pickKey(target.provider, target.model, target.effort),
    armedSwitchId ?? '',
  ].join('\0')
}

// A cancel outlives the row that started it: the reader can switch
// thread, and the same thread can show in two panes. The in-flight
// state therefore lives here, keyed by machine and thread, so a
// remount stays busy and cannot cancel twice, only the pane that
// pressed speaks the busy line, and a failure that settles while
// away is still there on return. The executing send is claimed the
// same way, so two panes never speak the switching line twice.
export type ArmedSwitchState = {
  phase: 'idle' | 'canceling' | 'failed'
  identity: string | null
  attempt: number
  speaker: string | null
  mounted: ReadonlyMap<string, string>
  executingSend: string | null
  executingSpeaker: string | null
}

const idle: ArmedSwitchState = {
  phase: 'idle',
  identity: null,
  attempt: 0,
  speaker: null,
  mounted: new Map(),
  executingSend: null,
  executingSpeaker: null,
}

const actions = new Map<string, ArmedSwitchState>()
const listeners = new Set<() => void>()

function put(scope: string, state: ArmedSwitchState) {
  actions.set(scope, state)
  for (const listener of listeners) listener()
}

export function subscribeArmedSwitch(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function getArmedSwitchState(scope: string): ArmedSwitchState {
  return actions.get(scope) ?? idle
}

export function mountArmedSwitch(scope: string, instance: string, identity: string) {
  const state = getArmedSwitchState(scope)
  if (state.mounted.get(instance) === identity) return
  const mounted = new Map(state.mounted)
  mounted.set(instance, identity)
  // A different pick supersedes a retained failure. The same pick
  // returning claims the failure, so its announcer transitions to
  // the line instead of mounting with it.
  if (state.phase === 'failed' && state.identity !== identity) {
    put(scope, { ...state, phase: 'idle', identity: null, speaker: null, mounted })
  } else if (state.phase === 'failed' && !state.speaker) {
    put(scope, { ...state, speaker: instance, mounted })
  } else {
    put(scope, { ...state, mounted })
  }
}

export function unmountArmedSwitch(scope: string, instance: string) {
  const state = actions.get(scope)
  if (!state || !state.mounted.has(instance)) return
  const mounted = new Map(state.mounted)
  mounted.delete(instance)
  put(scope, {
    ...state,
    mounted,
    // The busy line belongs to the pane that pressed. A failure
    // already spoken is not handed to another pane to repeat.
    speaker: state.phase === 'canceling' && state.speaker === instance ? null : state.speaker,
    executingSpeaker: state.executingSpeaker === instance ? null : state.executingSpeaker,
  })
}

export function beginArmedSwitchCancel(scope: string, instance: string, identity: string): number | null {
  const state = getArmedSwitchState(scope)
  if (state.phase === 'canceling') return null
  const attempt = state.attempt + 1
  put(scope, { ...state, phase: 'canceling', identity, attempt, speaker: instance })
  return attempt
}

export function failArmedSwitchCancel(scope: string, attempt: number) {
  const state = actions.get(scope)
  if (!state || state.phase !== 'canceling' || state.attempt !== attempt) return
  const speaker = state.speaker && state.mounted.get(state.speaker) === state.identity
    ? state.speaker
    : [...state.mounted].find(([, identity]) => identity === state.identity)?.[0] ?? null
  put(scope, { ...state, phase: 'failed', speaker })
}

export function succeedArmedSwitchCancel(scope: string, attempt: number) {
  const state = actions.get(scope)
  if (!state || state.phase !== 'canceling' || state.attempt !== attempt) return
  put(scope, { ...state, phase: 'idle', identity: null, speaker: null })
}

// The first pane to see an executing send speaks it. The send id is
// kept after that pane leaves, so a remaining or returning pane does
// not repeat the line for the same send.
export function claimArmedSwitchExecuting(scope: string, instance: string, sendId: string | null): boolean {
  const state = getArmedSwitchState(scope)
  if (!sendId) {
    if (state.executingSend) put(scope, { ...state, executingSend: null, executingSpeaker: null })
    return false
  }
  if (state.executingSend === sendId) return state.executingSpeaker === instance
  put(scope, { ...state, executingSend: sendId, executingSpeaker: instance })
  return true
}

export function armedSwitchSpoken(
  state: ArmedSwitchState,
  instance: string,
  identity: string,
  executing: boolean,
): string {
  if (executing || state.speaker !== instance || state.identity !== identity) return ''
  if (state.phase === 'canceling') return ARMED_SWITCH_CANCELING_LINE
  if (state.phase === 'failed') return ARMED_SWITCH_CANCEL_ERROR
  return ''
}
