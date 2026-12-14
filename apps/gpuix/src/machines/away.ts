// A machine that is away is not a crash. `MachineSet.clientFor` throws `OfflineError` while a machine cannot be reached; a
// surface that only reads in the background (an image, a branch list, completions) sits idle instead, and reads again
// once that machine is live. User actions keep the throwing accessors, so their error names the machine.
import { useCallback, useSyncExternalStore } from 'react'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import type { MachineConnectionStatus, ReconnectPhase } from '../../../../packages/koko-client/src/machines.ts'
import { machineHub } from './index.ts'

const LIVE: ReadonlySet<MachineConnectionStatus> = new Set(['online', 'relaying', 'needs-update'])

/** The part of the hub these helpers read; tests pass their own. */
export interface LivenessSource {
  set: { connection(machineId: string): { status: MachineConnectionStatus; phase?: ReconnectPhase } | undefined }
  onMachinesChanged(listener: () => void): () => void
}

/** An `OfflineError` (the machine cannot be reached now) or an `UnknownMachineError` (it left the list): nothing to call. */
export function isMachineAway(error: unknown): error is Error & { machineId?: string } {
  const name = error && typeof error === 'object' ? (error as { name?: unknown }).name : undefined
  return name === 'OfflineError' || name === 'UnknownMachineError'
}

/** `get()`, or `null` when it threw because its machine is away. Any other error still throws. */
export function orNullWhenAway<T>(get: () => T): T | null {
  try { return get() } catch (error) {
    if (isMachineAway(error)) return null
    throw error
  }
}

/** "SatyaMas is offline. Try again when it reconnects." — the one away sentence, so every surface words it the same. */
export function offlineSentence(name?: string): string {
  return `${name?.trim() ? name : 'This machine'} is offline. Try again when it reconnects.`
}

/**
 * The sentence a user action shows when its machine is away, naming the machine; `null` when the error is
 * something else (the caller words that its own way). `name` is what the surface calls the machine; without
 * it the error's own machine id is looked up, then its message's name, so an away error from any accessor
 * still names its machine instead of surfacing as a raw failure.
 */
export function awaySentence(error: unknown, name?: string): string | null {
  if (!isMachineAway(error)) return null
  if ((error as { name?: unknown }).name === 'UnknownMachineError') return 'That machine is no longer in your list.'
  const id = (error as { machineId?: unknown }).machineId
  let lookedUp = name
  if (!lookedUp && typeof id === 'string' && id) {
    try { if (machineHub().set.connection(id)) lookedUp = machineHub().set.displayName(id) } catch { /* no hub yet: the message's own name below still applies */ }
  }
  // Matching only: the name an away error already carries, never its text shown as-is.
  const inMessage = /^(.+?) is offline\b/i.exec(errorMessage(error))?.[1]
  return offlineSentence(lookedUp ?? (inMessage && inMessage !== 'This machine' ? inMessage : undefined))
}

/** Whether a machine can be reached now. `undefined` is the machine the user is at, always counted live here. */
export function machineLive(machineId: string | undefined, source: LivenessSource = machineHub()): boolean {
  if (!machineId) return true
  const connection = source.set.connection(machineId)
  return !!connection && LIVE.has(connection.status) && (connection.phase === undefined || connection.phase === 'live')
}

/**
 * Calls `onLive` once that machine turns live: on the next tick when it already is (unless `waitForChange`), else at the first
 * change that finds it live. An empty id (the app had not connected) calls it on the next change of any machine. Returns the
 * unsubscribe.
 */
export function onMachineLive(machineId: string | undefined, onLive: () => void, options: { waitForChange?: boolean; source?: LivenessSource } = {}): () => void {
  const source = options.source ?? machineHub()
  let done = false
  const fire = () => { if (done) return; done = true; off(); onLive() }
  const off = source.onMachinesChanged(() => { if (!machineId || machineLive(machineId, source)) fire() })
  const soon = !options.waitForChange && machineId && machineLive(machineId, source) ? setTimeout(fire, 0) : undefined
  return () => { done = true; clearTimeout(soon); off() }
}

const never = () => () => {}
/**
 * Whether a machine can be reached now, as a render input: put it in an effect's dependencies so a read that sat idle while the
 * machine was away runs again when it is back. Re-renders only when that machine's answer flips; free for this computer.
 */
export function useMachineLive(machineId: string | undefined): boolean {
  const subscribe = useCallback((listener: () => void) => machineId ? machineHub().onMachinesChanged(listener) : never(), [machineId])
  return useSyncExternalStore(subscribe, () => machineLive(machineId))
}
