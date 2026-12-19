import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { isSideChat } from './lineage.ts'

export function sideOwner(thread: Thread | undefined) {
  if (!thread || thread.status === 'archived' || !isSideChat(thread)) return
  const owner = thread.forked_from?.thread_id
  return owner && owner !== thread.id ? owner : undefined
}

// A notification can arrive before the hosted conversation mounts or while
// it already has the keyboard. Only the latest navigation may claim focus.
let pending: { pane: string; activate: () => void } | undefined
const mounted = new Set<string>()

export function cancelSideNavigation() {
  pending = undefined
}

function deliver(pane: string) {
  const request = pending
  if (request?.pane !== pane) return
  queueMicrotask(() => {
    if (pending !== request || !mounted.has(pane)) return
    pending = undefined
    request.activate()
  })
}

export function requestSideNavigation(pane: string, activate: () => void) {
  pending = { pane, activate }
  if (mounted.has(pane)) deliver(pane)
}

export function registerSideConversation(pane: string) {
  mounted.add(pane)
  deliver(pane)
  return () => { mounted.delete(pane) }
}
