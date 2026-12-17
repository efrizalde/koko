// A save that failed because its machine's connection dropped retries once when that machine is back (#592).
//
// Only connection failures arm a retry: an offline problem, an `OfflineError` / `ConnectionClosedError`, or a
// machine-set unreachable code. A permission or disk failure keeps today's behavior (one notice, manual retry,
// no loop), and a conflict always wins: the retry goes through `saveBuffer`, whose expected version turns a
// file changed on disk in the meantime into the conflict state instead of overwriting it. The retry waits for
// the session to settle after reconnecting, and flapping cancels and re-arms the one pending retry per buffer
// instead of stacking. If the retry itself fails for a connection reason, it waits for the next drop-and-return
// rather than firing again into a connection that claims to be live. A file deleted from disk drops
// its held retry outright (#296): saving stays off while it is gone, and its return is a conflict
// for Overwrite / Reload, never a silent write. This runs whether autosave is on or off:
// a manual save lost to a dropped connection is the same lost edit.
//
// The scheduler core (`createSaveRetry`) takes its clock, save, and liveness as dependencies so the rules are
// unit tested without timers or a daemon; the wiring below binds it to `fileBuffers.ts` and machine liveness.
import { problemOf } from '../../../../packages/koko-client/src/problem.ts'
import { machineLive } from '../machines/away.ts'
import { machineHub } from '../machines/index.ts'
import { getState, machineOfProjectId, machineOfThreadId, subscribe as subscribeApp } from '../state.ts'
import { dirtyBufferKeys, getBuffer, saveBuffer, subscribeBuffers, type FileBuffer } from './fileBuffers.ts'

/** How long a reconnected session must stay live before the pending save fires into it. */
export const SAVE_RETRY_SETTLE_MS = 750

const UNREACHABLE_CODES: ReadonlySet<string> = new Set(['unreachable', 'no_route', 'refresh_failed'])

/** Whether a save failure was the connection, not the file: the only kind that earns an automatic retry. */
export function isConnectionError(error: unknown): boolean {
  if (problemOf(error)?.kind === 'offline') return true
  if (!error || typeof error !== 'object') return false
  const { name, code } = error as { name?: unknown; code?: unknown }
  return name === 'OfflineError' || name === 'ConnectionClosedError' || name === 'OutcomeUnknownError'
    || (typeof code === 'string' && UNREACHABLE_CODES.has(code))
}

/** The slice of a buffer the scheduler reads. */
export interface SaveRetryBufferState { dirty: boolean; saving: boolean; conflict: unknown; gone?: boolean; error: Error | null }

export interface SaveRetryDeps {
  buffer(key: string): SaveRetryBufferState | undefined
  save(key: string): Promise<boolean>
  /** Whether the machine that owns this buffer is reachable and settled enough to try. */
  live(key: string): boolean
  settleMs(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

export function createSaveRetry(deps: SaveRetryDeps) {
  const pending = new Set<string>() // buffers owed one retry
  const awaitingReconnect = new Set<string>() // retry already spent into a live-claiming connection; needs a drop and return
  const timers = new Map<string, unknown>()
  const seenErrors = new Map<string, Error>() // last failure episode handled per buffer, by identity
  const retrying = new Set<string>() // the retry save is in flight; its outcome is decided in `fire`, not by the sweep

  const cancel = (key: string) => {
    const handle = timers.get(key)
    if (handle !== undefined) { deps.clearTimer(handle); timers.delete(key) }
  }
  const drop = (key: string) => { cancel(key); pending.delete(key); awaitingReconnect.delete(key) }
  const arm = (key: string) => {
    if (!pending.has(key) || timers.has(key) || awaitingReconnect.has(key) || !deps.live(key)) return
    timers.set(key, deps.setTimer(() => { timers.delete(key); void fire(key) }, deps.settleMs()))
  }

  async function fire(key: string): Promise<void> {
    const buffer = deps.buffer(key)
    if (!buffer || !buffer.dirty || buffer.conflict || buffer.gone) { drop(key); return } // a deleted file drops its held save (#296)
    if (buffer.saving) { arm(key); return } // a save is in flight; look again after another settle span
    if (!buffer.error) { drop(key); return } // saved since, and any newer text is a fresh edit, not this failure
    pending.delete(key) // the one retry is spent, whatever it finds
    retrying.add(key)
    const saved = await deps.save(key).finally(() => retrying.delete(key))
    const after = deps.buffer(key)
    if (!after || saved || !after.dirty || after.conflict || after.gone) return
    if (after.error && isConnectionError(after.error)) {
      // Still unreachable despite claiming live: wait for it to drop and come back, never a retry loop.
      pending.add(key)
      awaitingReconnect.add(key)
      if (after.error) seenErrors.set(key, after.error)
    }
    // A non-connection failure keeps today's behavior: the error line, a manual retry, nothing pending.
  }

  /** A buffer's state changed: a fresh connection failure arms its retry; anything resolved or conflicted drops it. */
  function stateChanged(key: string) {
    const buffer = deps.buffer(key)
    if (!buffer) { drop(key); seenErrors.delete(key); return }
    if (buffer.conflict || buffer.gone || !buffer.dirty) { drop(key); if (!buffer.error) seenErrors.delete(key); return }
    if (!buffer.error) { seenErrors.delete(key); return } // a save is running or landed; a pending retry stays owed
    if (seenErrors.get(key) === buffer.error) return // the same failure episode, already decided
    seenErrors.set(key, buffer.error)
    if (retrying.has(key)) return // `fire` decides what this failure earns
    if (isConnectionError(buffer.error)) { pending.add(key); arm(key) }
    else drop(key) // the newest failure is not the connection's fault; no automatic retry
  }

  /** Liveness may have changed (a machine reconnected, dropped, or finished settling): re-check every pending retry. */
  function connectionChanged() {
    for (const key of [...pending]) {
      if (deps.live(key)) arm(key)
      else { cancel(key); awaitingReconnect.delete(key) } // it dropped: the next return may fire the retry
    }
  }

  return {
    stateChanged,
    connectionChanged,
    /** Test seam: whether a retry is owed for `key`, and whether its settle timer is running. */
    pending: (key: string) => pending.has(key),
    scheduled: (key: string) => timers.has(key),
    pendingCount: () => pending.size,
  }
}

// The machine that owns a buffer: its thread's, else its project's; `undefined` is the machine the user is at,
// whose liveness is the app connection itself being open.
function machineOfBuffer(buffer: FileBuffer): string | undefined {
  if ('threadId' in buffer.root && buffer.root.threadId) return machineOfThreadId(buffer.root.threadId)
  return 'projectId' in buffer.root ? machineOfProjectId(buffer.root.projectId) : undefined
}

const retry = createSaveRetry({
  buffer: (key) => getBuffer(key),
  save: (key) => saveBuffer(key),
  live: (key) => {
    const buffer = getBuffer(key)
    if (!buffer) return false
    const machine = machineOfBuffer(buffer)
    return machine ? machineLive(machine) : getState().status === 'open'
  },
  settleMs: () => SAVE_RETRY_SETTLE_MS,
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
})

// Re-check every dirty buffer (and every key already owed a retry, so a discard drops it) on buffer changes.
// The hub subscription starts only once a retry is actually owed, so importing the editor never builds the hub.
const known = new Set<string>()
let watchingHub = false
subscribeBuffers(() => {
  for (const key of dirtyBufferKeys()) known.add(key)
  for (const key of [...known]) {
    retry.stateChanged(key)
    if (!getBuffer(key)) known.delete(key)
  }
  if (retry.pendingCount() > 0 && !watchingHub) {
    watchingHub = true
    machineHub().onMachinesChanged(() => retry.connectionChanged())
  }
})
subscribeApp(() => { if (retry.pendingCount() > 0) retry.connectionChanged() })
