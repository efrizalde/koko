// Send-and-advance (#256): one modified send that moves on after sending. In a new chat it starts the thread in
// the background and leaves a fresh draft with the same project, workspace mode, and base branch; in an idle
// thread it sends, then opens the next thread in visible sidebar order (a new draft after the last one).
//
// The chord composes with the send chord: send is plain Enter today, so advance adds the primary modifier
// (⌘↵, Ctrl+Enter off macOS). When the keybindings work (#35) makes send itself require the modifier, advance
// adds Shift instead (⌘⇧↵); `advanceChord` holds that rule in one place for the remapping to plug into.
// While a turn runs, ⌘↵ keeps steering: advance only applies where nothing is running.
import { isFreeChatProject, type ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { newThread, openThread } from '../nav/history.ts'
import { isPrimaryChord, type KeyMods } from '../platform/keys.ts'
import type { Row } from '../sidebar/model.ts'
import { visibleSidebarRows } from '../sidebar/visibleRows.ts'
import { getState } from '../state.ts'
import { pendingFor, subscribePending } from './pending.ts'

/** A send chord as modifier requirements on Enter. Send is plain Enter until #35 makes it configurable. */
export interface SendChord {
  /** The send chord itself requires the primary modifier (⌘ / Ctrl). */
  primary: boolean
}

export const SEND_CHORD: SendChord = { primary: false }

/** The advance chord for a send chord: the primary modifier, plus Shift when send already requires it. */
export function advanceChord(send: SendChord = SEND_CHORD): { primary: true; shift: boolean } {
  return { primary: true, shift: send.primary }
}

/** The advance chord's label in macOS glyphs (labels convert off macOS, `platform/keys.ts`). */
export const advanceChordLabel = (send: SendChord = SEND_CHORD): string => (advanceChord(send).shift ? '⌘⇧↵' : '⌘↵')

/** Whether a key event is the advance chord (AltGr-safe: `isPrimaryChord` excludes the other command key and Alt). */
export function isAdvanceKey(key: string | undefined, modifiers: KeyMods, send: SendChord = SEND_CHORD): boolean {
  return key === 'enter' && isPrimaryChord(modifiers, { shift: advanceChord(send).shift })
}

/** The thread rows of the visible sidebar, in display order. Child rows are part of their parent's entry. */
export function visibleThreadIds(rows: readonly Row[]): ThreadId[] {
  return rows.flatMap((row) => (row.kind === 'thread' ? [row.thread.id] : []))
}

/**
 * The next visible thread after `currentId`, or null when it is the last one (the caller opens a new draft).
 * A current thread the rows leave out (a filter hides it while it is open) advances by the thread list's own
 * order to the next thread the rows do show.
 */
export function nextVisibleThreadId(rows: readonly Row[], threads: readonly { id: ThreadId }[], currentId: ThreadId): ThreadId | null {
  const visible = visibleThreadIds(rows)
  const at = visible.indexOf(currentId)
  if (at >= 0) return visible[at + 1] ?? null
  const shown = new Set(visible)
  const from = threads.findIndex((thread) => thread.id === currentId)
  if (from < 0) return visible[0] ?? null
  return threads.slice(from + 1).find((thread) => shown.has(thread.id))?.id ?? null
}

export type SendSettlement = 'accepted' | 'waiting' | 'failed'

/**
 * Waits for a pending send to settle: `accepted` (the daemon took it), `waiting` (queued locally for an away
 * machine — accepted locally, delivery pending), or `failed` (the bubble carries the failure). A send held by
 * its agent's update (`waiting_update`) has not settled: the daemon has not answered it yet. An accepted send
 * leaves the pending store once its message lands, so a send that was seen and then vanishes counts as accepted.
 * A send still in flight after `timeoutMs` reports `failed` for advance purposes: the user stays with the bubble.
 */
export function waitForSendSettlement(threadId: ThreadId, sendId: string, timeoutMs = 60_000): Promise<SendSettlement> {
  return new Promise((resolve) => {
    let seen = false
    let done = false
    const finish = (settlement: SendSettlement) => {
      if (done) return
      done = true
      stop()
      clearTimeout(timer)
      resolve(settlement)
    }
    const check = () => {
      const send = pendingFor(threadId).find((p) => p.id === sendId)
      if (!send) {
        if (seen) finish('accepted')
        return
      }
      seen = true
      if (send.state !== 'sending' && send.state !== 'waiting_update') finish(send.state)
    }
    const stop = subscribePending(check)
    const timer = setTimeout(() => finish('failed'), timeoutMs)
    check()
  })
}

/**
 * After an accepted send in an idle thread: open the next thread in visible sidebar order, or a new draft in the
 * current thread's project after the last one. Returns where it went, for feedback and tests.
 */
export function advanceToNextThread(currentId: ThreadId): { kind: 'thread'; id: ThreadId } | { kind: 'draft' } {
  const state = getState()
  const rows = visibleSidebarRows()
  const next = nextVisibleThreadId(rows, state.threads, currentId)
  if (next) {
    const thread = state.threads.find((t) => t.id === next)
    openThread(next, thread?.machineId)
    return { kind: 'thread', id: next }
  }
  const current = state.threads.find((t) => t.id === currentId)
  newThread(current && !isFreeChatProject(current.project_id) ? current.project_id : undefined)
  return { kind: 'draft' }
}
