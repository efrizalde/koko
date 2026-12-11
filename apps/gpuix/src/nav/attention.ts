// Attention triage actions: mark a thread unread for a second look, and jump
// to the next thread needing attention. The order and the mark-unread rules
// live in the shared client (`threadAttention.ts`), the same ones the
// sidebar's attention view reads, so the cycle matches what the sidebar
// shows. Marks persist with the nav prefs (`nav/live.ts`).
import { attentionItems, markUnreadSignals, nextAttentionThread } from '../../../../packages/koko-client/src/threadAttention.ts'
import { inSpace } from '../../../../packages/koko-client/src/spaces.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { getFocusedPaneId, getState } from '../state.ts'
import { currentSpaceId } from '../spaces/current.ts'
import { openThread } from './history.ts'
import { getNav, setNav } from './store.ts'

/** Flag a thread for a second look: its unread mark returns, and a dismissal that waved it off is lifted. */
export function markThreadUnread(id: string) {
  const nav = getNav()
  const next = markUnreadSignals({ unread: nav.unread, attentionDismissals: nav.attentionDismissals }, id)
  setNav({ unread: next.unread, attentionDismissals: next.attentionDismissals })
}

/** Open the next thread needing attention (blocked, then failed, then finished-unseen), wrapping around. True when one opened. */
export function goToNextAttention(): boolean {
  const state = getState()
  const nav = getNav()
  const threads = state.threads.filter((thread) => inSpace(thread.project_id, state.projects, currentSpaceId()))
  const items = attentionItems(threads, { unread: nav.unread, attentionDismissals: nav.attentionDismissals, pending: nav.pending, now: Date.now() })
  const next = nextAttentionThread(items, state.selectedId)
  if (!next) return false
  openThread(next.id)
  // The composer takes the keyboard on arrival: the point of the jump is to answer.
  queueMicrotask(() => focusThreadComposer(getFocusedPaneId()))
  return true
}
