// Manual "mark unread" (#50): the mark is the daemon's, scoped to this
// device, synced to every client of the thread's machine, and cleared
// only by a read receipt carrying its token. `nav/live.ts` keeps the
// list current.
import {
  canMarkUnread,
  manualUnreadRecord,
  markAllReadTargets,
  markUnreadSignals,
  ownManualMark,
} from '../../../../packages/koko-client/src/threadAttention.ts'
import type { ManualUnreadMark } from '../../../../packages/koko-client/src/types.ts'
import { callThread, getState, type StateThread } from '../state.ts'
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
/**
 * Toggle the open thread between read and unread (#50), for the assignable
 * command in Settings › Keyboard. It acts on the latest result marker (the
 * unread dot) under the same permissions as the menu action: a thread that
 * waits or errored does not toggle, and another device's manual mark is
 * never cleared from here, so a dot only that mark raises stays. True when
 * the marker flipped, so the chord is consumed only then.
 */
export function toggleThreadRead(id: string): boolean {
  const nav = getNav()
  const thread = getState().threads.find((t) => t.id === id)
  if (!thread || !canMarkUnread(thread, { pending: nav.pending })) return false
  if (!nav.unread[id]) {
    markThreadUnread(id)
    return true
  }
  if (!nav.automaticUnread[id] && !ownManualMark(nav.manualUnread, id, desktopDeviceId())) return false
  clearThreadUnread(id)
  return true
}

export function clearAutomaticUnread(id: string) {
  const nav = getNav()
  if (nav.automaticUnread[id]) {
    const automaticUnread = { ...nav.automaticUnread }
    delete automaticUnread[id]
    setNav({ automaticUnread })
  }
}

export function clearThreadUnread(id: string) {
  clearAutomaticUnread(id)
  const own = ownManualMark(getNav().manualUnread, id, desktopDeviceId())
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

/**
 * The one unread sweep every surface shares: the named threads' local
 * finished-unseen marks clear here, and this device's manual marks clear on
 * their daemon by token (another device's mark stands, as with opening a
 * thread). Threads not named keep every mark, so a scoped sweep never
 * touches snoozed or other-machine threads it did not select.
 */
function sweepUnread(ids: readonly string[]) {
  const nav = getNav()
  if (ids.some((id) => nav.automaticUnread[id])) {
    const automaticUnread = { ...nav.automaticUnread }
    for (const id of ids) delete automaticUnread[id]
    setNav({ automaticUnread })
  }
  for (const id of ids) {
    const own = ownManualMark(getNav().manualUnread, id, desktopDeviceId())
    if (!own) continue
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
}

/**
 * What the Projects header's mark-all-as-read would clear right now: this
 * machine's awake unread threads (a listed thread with no `machineId` is
 * this machine's). Snoozed and other-machine threads are out of scope.
 */
export function markAllReadHere(threads: readonly StateThread[], unread: Readonly<Record<string, unknown>>): StateThread[] {
  return markAllReadTargets(threads, { unread, manualUnread: manualUnreadRecord(getNav().manualUnread) }, (thread) => !thread.machineId)
}

/** Mark every thread `markAllReadHere` names as read, through the shared sweep. */
export function markAllThreadsRead() {
  sweepUnread(markAllReadHere(getState().threads, getNav().unread).map((thread) => thread.id))
}

/** Dismiss every attention claim: dismissals cover waiting and failed threads, the shared sweep clears their unread marks. */
export function dismissAllAttention(items: readonly { thread: { id: string } }[]) {
  const dismissals = { ...getNav().attentionDismissals }
  for (const item of items) {
    const thread = getState().threads.find((t) => t.id === item.thread.id)
    if (thread) dismissals[thread.id] = thread.last_seq
  }
  setNav({ attentionDismissals: dismissals })
  sweepUnread(items.map((item) => item.thread.id))
}
