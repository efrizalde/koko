// Attention triage: jump to the next thread needing attention. Marking a
// thread unread lives in `manualUnread.ts`; the order is the shared
// client's (`threadAttention.ts`), the same one the sidebar's attention
// view reads, so the cycle matches what the sidebar shows.
import { attentionItems, nextAttentionThread } from '../../../../packages/koko-client/src/threadAttention.ts'
import { inSpace } from '../../../../packages/koko-client/src/spaces.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { getFocusedPaneId, getState } from '../state.ts'
import { currentSpaceId } from '../spaces/current.ts'
import { openThread } from './history.ts'
import { getNav } from './store.ts'

export { applyManualMarks, clearThreadUnread, dismissAllAttention, markThreadUnread, toggleThreadRead } from './manualUnread.ts'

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
