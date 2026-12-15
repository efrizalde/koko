// Manual "mark unread" (#50): the mark is the daemon's, scoped to this
// device, synced to every client of the thread's machine, and cleared
// only by a read receipt carrying its token. `nav/live.ts` keeps the
// list current.
import {
  canMarkUnread,
  markUnreadSignals,
  ownManualMark,
} from '../../../../packages/koko-client/src/threadAttention.ts'
import type { ManualUnreadMark } from '../../../../packages/koko-client/src/types.ts'
import { callThread, getState } from '../state.ts'
import { desktopDeviceId } from './device.ts'
import { getNav, setNav, type NavManualUnreadMark } from './store.ts'

const METHOD_NOT_FOUND = -32601
const unsupported = (error: unknown) =>
  !!error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === METHOD_NOT_FOUND

/**
 * Fold a daemon's mark list in. A whole list (no `threadId`) replaces this
 * window's daemon's marks and keeps other machines'; a thread's marks
 * replace that thread's, tagged with the machine that holds them.
 */
export function applyManualMarks(marks: readonly ManualUnreadMark[], threadId?: string, machineId?: string) {
  if (threadId === undefined) {
    const kept = getNav().manualUnread.filter((mark) => mark.machineId)
    const next: NavManualUnreadMark[] = [...kept, ...marks]
    setNav({ manualUnread: next })
    return
  }
  const kept = getNav().manualUnread.filter((mark) => mark.thread_id !== threadId)
  const mine = marks.filter((mark) => mark.thread_id === threadId).map((mark) => ({ ...mark, machineId }))
  setNav({ manualUnread: [...kept, ...mine] })
}

/**
 * Flag a thread for a second look. Hidden while the thread waits or
 * errored (`canMarkUnread`); the daemon refuses those too. A dismissal
 * that waved it off is lifted. An older daemon without the method keeps
 * the old local mark, so the action still works there.
 */
export function markThreadUnread(id: string) {
  const nav = getNav()
  const thread = getState().threads.find((t) => t.id === id)
  if (thread && !canMarkUnread(thread, { pending: nav.pending })) return
  const next = markUnreadSignals({ unread: nav.automaticUnread, attentionDismissals: nav.attentionDismissals }, id)
  setNav({ attentionDismissals: next.attentionDismissals })
  void callThread(id, 'threads.unread.set', { thread_id: id, device_id: desktopDeviceId(), unread: true }, thread?.machineId)
    .then((marks) => applyManualMarks(marks, id, thread?.machineId))
    .catch((error) => {
      if (unsupported(error)) setNav({ automaticUnread: next.unread })
    })
}

/**
 * The read receipt for opening a thread: the finished-unseen mark clears
 * locally, and this device's manual mark clears on the daemon only with
 * the token it carried when the thread opened, so a mark made after (or
 * on another device) stands. The manual mark leaves the list when the
 * daemon answers, never optimistically.
 */
export function clearThreadUnread(id: string) {
  const nav = getNav()
  if (nav.automaticUnread[id]) {
    const automaticUnread = { ...nav.automaticUnread }
    delete automaticUnread[id]
    setNav({ automaticUnread })
  }
  const own = ownManualMark(nav.manualUnread, id, desktopDeviceId())
  if (!own) return
  const thread = getState().threads.find((t) => t.id === id)
  void callThread(
    id,
    'threads.unread.set',
    { thread_id: id, device_id: desktopDeviceId(), unread: false, token: own.token },
    thread?.machineId,
  )
    .then((marks) => applyManualMarks(marks, id, thread?.machineId))
    .catch(() => {})
}

/** Dismiss every attention claim: local marks clear, dismissals cover the rest, own manual marks clear by token. */
export function dismissAllAttention(items: readonly { thread: { id: string } }[]) {
  const nav = getNav()
  const dismissals = { ...nav.attentionDismissals }
  for (const item of items) {
    const thread = getState().threads.find((t) => t.id === item.thread.id)
    if (thread) dismissals[thread.id] = thread.last_seq
  }
  setNav({ automaticUnread: {}, attentionDismissals: dismissals })
  for (const item of items) {
    const own = ownManualMark(getNav().manualUnread, item.thread.id, desktopDeviceId())
    if (!own) continue
    const thread = getState().threads.find((t) => t.id === item.thread.id)
    void callThread(
      item.thread.id,
      'threads.unread.set',
      { thread_id: item.thread.id, device_id: desktopDeviceId(), unread: false, token: own.token },
      thread?.machineId,
    )
      .then((marks) => applyManualMarks(marks, item.thread.id, thread?.machineId))
      .catch(() => {})
  }
}
