// File-editor autosave (#336): an opt-in, per-device setting that saves a dirty buffer after a chosen idle delay.
//
// The timer is the easy half; the rules are the point. Every edit restarts the wait, and text that returns to the
// on-disk content cancels it. A buffer whose file changed on disk (the conflict bar's Overwrite / Reload state) is
// never autosaved over the change: it waits for the user's choice, and Overwrite saves the kept edits at once. A failed
// autosave keeps the draft, shows one notice per failure episode (an episode ends at the next successful save),
// and retries on the next edit or explicit save — never a stack of repeats, never a retry loop. Success is silent:
// the tab's dirty dot and the header's "Unsaved" clear exactly as they do for ⌘S. Leaving the file view (another
// tab, another thread, another project) and closing the window flush pending autosaves at once instead of waiting
// out the delay. With the setting off, nothing here writes and manual save behaves exactly as before.
//
// The scheduler core (`createAutosaver`) takes its clock, save, and notice as dependencies so the rules are unit
// tested without timers or a daemon; the wiring below binds it to `fileBuffers.ts` and the problem toast.
import { appendFileSync } from 'node:fs'
import { useSyncExternalStore } from 'react'
import { readPref, writePref } from '../platform/prefs.ts'
import { toastProblem } from '../problems/toast.ts'
import { bufferKeysForThread, dirtyBufferKeys, getBuffer, onBufferText, saveBuffer, subscribeBuffers } from './fileBuffers.ts'
import { leaveDecision, registerFileLeaveGuard, registerThreadLeaveGuard } from './leaveGuard.ts'
import { requestCloseDirty } from '../tabs/closeDirtyRequest.ts'
import './saveRetry.ts' // a connection-failed save retries on reconnect, autosave on or off (#592)

export const AUTOSAVE_DEFAULT_MS = 2000
export const AUTOSAVE_MIN_MS = 500
export const AUTOSAVE_MAX_MS = 10_000
export const AUTOSAVE_STEP_MS = 500
const KEY_ON = 'editor.autosave'
const KEY_MS = 'editor.autosaveDelayMs'

export const normalizeAutosaveDelay = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value)
    ? Math.round(Math.min(AUTOSAVE_MAX_MS, Math.max(AUTOSAVE_MIN_MS, value)) / AUTOSAVE_STEP_MS) * AUTOSAVE_STEP_MS
    : AUTOSAVE_DEFAULT_MS

// Pins for tests and captures (read once, never written, like the panel-duration pin): KOKO_EDITOR_AUTOSAVE=1|0
// forces the switch, KOKO_EDITOR_AUTOSAVE_MS forces the delay.
const PIN_ON = process.env.KOKO_EDITOR_AUTOSAVE !== undefined ? process.env.KOKO_EDITOR_AUTOSAVE === '1' : null
const PIN_MS = process.env.KOKO_EDITOR_AUTOSAVE_MS !== undefined ? normalizeAutosaveDelay(Number(process.env.KOKO_EDITOR_AUTOSAVE_MS)) : null
let enabled = PIN_ON ?? readPref<unknown>(KEY_ON, false) === true
let delayMs = PIN_MS ?? normalizeAutosaveDelay(readPref<unknown>(KEY_MS, AUTOSAVE_DEFAULT_MS))
const prefListeners = new Set<() => void>()
const emitPrefs = () => { for (const listener of [...prefListeners]) listener() }

export const autosaveEnabled = () => enabled
export const autosaveDelayMs = () => delayMs

export function setAutosaveEnabled(next: boolean) {
  if (PIN_ON === null) writePref(KEY_ON, next)
  if (next === enabled) return
  enabled = next
  emitPrefs()
  autosaver.settingsChanged()
}

export function setAutosaveDelayMs(ms: number) {
  const next = normalizeAutosaveDelay(ms)
  if (PIN_MS === null) writePref(KEY_MS, next)
  if (next === delayMs) return
  delayMs = next
  emitPrefs()
  autosaver.settingsChanged()
}

export function useAutosaveEnabled(): boolean {
  return useSyncExternalStore((listener) => { prefListeners.add(listener); return () => { prefListeners.delete(listener) } }, () => enabled)
}

export function useAutosaveDelayMs(): number {
  return useSyncExternalStore((listener) => { prefListeners.add(listener); return () => { prefListeners.delete(listener) } }, () => delayMs)
}

/** The slice of a buffer the scheduler reads. */
export interface AutosaveBufferState { dirty: boolean; saving: boolean; conflict: unknown; gone?: boolean; error: Error | null; text?: string; convertPrompt?: { text: string } | null }

export interface AutosaverDeps {
  enabled(): boolean
  delayMs(): number
  buffer(key: string): AutosaveBufferState | undefined
  dirtyKeys(): string[]
  save(key: string): Promise<boolean>
  /** One failure-episode notice, with a retry. */
  notify(key: string, error: Error): void
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(handle: unknown): void
}

export function createAutosaver(deps: AutosaverDeps) {
  const timers = new Map<string, unknown>()
  const episodes = new Set<string>() // keys whose failure notice already showed; cleared by the next successful save
  const conflicted = new Set<string>() // keys last seen conflicted, so clearing the conflict re-arms
  const known = new Set<string>() // keys worth re-checking on state changes

  const cancel = (key: string) => {
    const handle = timers.get(key)
    if (handle !== undefined) { deps.clearTimer(handle); timers.delete(key) }
  }
  const eligible = (key: string) => {
    const buffer = deps.buffer(key)
    // A convert prompt about exactly this text waits for the user's choice, like a conflict.
    return !!buffer && buffer.dirty && !buffer.conflict && !buffer.gone && buffer.convertPrompt?.text !== buffer.text
  }
  const arm = (key: string) => {
    cancel(key)
    if (!deps.enabled() || !eligible(key)) return
    timers.set(key, deps.setTimer(() => { timers.delete(key); void fire(key, true) }, deps.delayMs()))
  }

  async function fire(key: string, notify: boolean): Promise<void> {
    if (!deps.enabled() || !eligible(key)) return
    if (deps.buffer(key)!.saving) { arm(key); return } // a save is in flight; look again after another idle span
    const saved = await deps.save(key)
    const after = deps.buffer(key)
    if (!after) { episodes.delete(key); conflicted.delete(key); return }
    if (saved) {
      episodes.delete(key)
      if (after.dirty && !after.conflict) arm(key) // typed during the save: the new text waits its own idle span
      return
    }
    if (after.conflict || after.gone) { conflicted.add(key); return } // the conflict bar is the notice; waits for Overwrite / Reload
    if (notify && !episodes.has(key)) { episodes.add(key); deps.notify(key, after.error ?? new Error('The file could not be saved.')) }
    // No timer: the next edit (or an explicit save) retries, per the failure rule.
  }

  /** Text changed (every keystroke): restart the wait, or cancel it when the text is back to the on-disk content. */
  function edited(key: string) {
    known.add(key)
    const buffer = deps.buffer(key)
    if (!buffer) { cancel(key); episodes.delete(key); conflicted.delete(key); known.delete(key); return }
    if (!buffer.dirty) { cancel(key); if (!buffer.error) episodes.delete(key); return }
    if (buffer.conflict || buffer.gone) { cancel(key); conflicted.add(key); return }
    arm(key)
  }

  /** A buffer's state changed without a text event (save finished, conflict appeared or resolved, buffer gone). */
  function stateChanged(key: string) {
    const buffer = deps.buffer(key)
    if (!buffer) { cancel(key); episodes.delete(key); conflicted.delete(key); known.delete(key); return }
    if (buffer.conflict || buffer.gone) { cancel(key); conflicted.add(key); return }
    if (!buffer.dirty) { cancel(key); conflicted.delete(key); if (!buffer.error) episodes.delete(key); return }
    // The conflict cleared without a save: the kept edits autosave after the idle delay, like fresh typing.
    if (conflicted.delete(key)) arm(key)
  }

  /** Save now instead of waiting out the delay (leaving the file view, closing the window). Conflicted buffers stay. */
  async function flush(keys?: string[], notify = true): Promise<void> {
    if (!deps.enabled()) return
    const targets = (keys ?? deps.dirtyKeys()).filter((key) => eligible(key))
    for (const key of targets) cancel(key)
    await Promise.all(targets.map((key) => fire(key, notify)))
  }

  /** The switch or the delay changed: off cancels everything; on re-arms every dirty buffer at the new delay. */
  function settingsChanged() {
    if (!deps.enabled()) { for (const key of [...timers.keys()]) cancel(key); return }
    for (const key of deps.dirtyKeys()) { known.add(key); arm(key) }
  }

  return {
    edited,
    stateChanged,
    flush,
    settingsChanged,
    /** Re-check every known buffer after a state emission. */
    sweep() { for (const key of [...known]) stateChanged(key) },
    /** Test seam: whether a save is currently scheduled for `key`. */
    scheduled: (key: string) => timers.has(key),
  }
}

// File views currently mounted: while one shows a buffer, its inline error line is the failure notice, so the
// toast stays quiet (DESIGN.md: never duplicate a failure as both). The toast is for failures the reader would
// otherwise miss — autosave's whole point is saving while they are looking at the thread, not the file.
const visibleViews = new Set<string>()
export function setFileViewVisible(key: string, visible: boolean) {
  if (visible) visibleViews.add(key)
  else visibleViews.delete(key)
}

// Test seam (like KOKO_BADGE_LOG): KOKO_AUTOSAVE_LOG=<file> appends one line per scheduler decision.
const LOG = process.env.KOKO_AUTOSAVE_LOG
const log = (line: string) => { if (LOG) { try { appendFileSync(LOG, `${line}\n`) } catch { /* the seam never breaks the app */ } } }

const autosaver = createAutosaver({
  enabled: autosaveEnabled,
  delayMs: autosaveDelayMs,
  buffer: (key) => getBuffer(key),
  dirtyKeys: dirtyBufferKeys,
  save: async (key) => { const saved = await saveBuffer(key); log(`save ${key} -> ${saved}`); return saved },
  notify: (key, error) => {
    log(`notify ${key} visible=${visibleViews.has(key)}: ${error.message}`)
    if (visibleViews.has(key)) return // the file tab's error line already says it, with its own retry
    const name = getBuffer(key)?.path.split('/').pop() ?? 'the file'
    toastProblem(error, { action: `save ${name}`, id: `autosave:${key}`, retry: () => { void saveBuffer(key) } })
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
})

onBufferText((key) => { log(`edited ${key}`); autosaver.edited(key) })
subscribeBuffers(() => autosaver.sweep())

/** Flush pending autosaves now (all dirty buffers, or the given keys). A no-op while autosave is off. */
export const flushAutosaves = (keys?: string[], notify = true) => { log(`flush ${keys?.join(',') ?? 'all'} notify=${notify}`); return autosaver.flush(keys, notify) }

/**
 * Leaving one draft behind (#296): true when the navigation is blocked or deferred, with `proceed` owned by
 * the flush or the dialog. A failed or conflicted draft blocks at once; pending edits under autosave flush
 * first and block only if that save fails. `proceed` re-runs the navigation, so a second blocked draft
 * raises its own dialog next.
 */
export function guardFileLeave(key: string | null, proceed: () => void): boolean {
  if (!key) return false
  const buffer = getBuffer(key)
  const decision = leaveDecision(buffer, enabled)
  if (decision === 'allow') return false
  const name = buffer!.path.split('/').pop() || buffer!.path
  if (decision === 'flush') {
    log(`leave flush ${key}`)
    void saveBuffer(key).then((saved) => {
      if (saved && !getBuffer(key)?.dirty) proceed()
      else if (getBuffer(key)?.dirty) requestCloseDirty({ buffer: key, name, close: proceed })
      else proceed()
    })
    return true
  }
  log(`leave blocked ${key} ${decision}`)
  requestCloseDirty({ buffer: key, name, close: proceed })
  return true
}

registerFileLeaveGuard(guardFileLeave)

// Thread switch: leaving a thread whose editor holds a failed, conflicted, or (under autosave) pending
// draft goes through the same guard, one draft at a time.
registerThreadLeaveGuard((fromThreadId, proceed) => {
  for (const key of bufferKeysForThread(fromThreadId)) {
    if (guardFileLeave(key, proceed)) return true
  }
  return false
})
