// Optimistic sends (model and transcript merge: `packages/koko-client/src/pendingSends.ts`). This module is the app's
// one store, its React bindings, and the reset when the daemon environment changes. A rejected send stays as a failed
// bubble with Retry and Edit (`transcript/Turn.tsx`).
import { useSyncExternalStore } from 'react'
import { createPendingStore, noteAgentUpdateWait, type PendingSend } from '../../../../packages/koko-client/src/pendingSends.ts'
import type { ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import type { ThreadId } from '../../../../packages/koko-client/src/types.ts'

export { settledPending, withPending, type PendingSend } from '../../../../packages/koko-client/src/pendingSends.ts'

const store = createPendingStore()
export const subscribePending = store.subscribe
export const pendingFor = store.pendingFor
export const addPending = store.add
export const updatePending = store.update
export const removePending = store.remove
/** A send held by its agent's update shows as waiting on its bubble, and clears when the wait ends. */
export const notePendingAgentUpdateWait = (event: ThreadEvent) => noteAgentUpdateWait(store, event)

export function usePendingSends(threadId: ThreadId | null | undefined) {
  return useSyncExternalStore(subscribePending, () => pendingFor(threadId))
}
export function usePendingSend(threadId: ThreadId | null | undefined, id: string | undefined): PendingSend | null {
  return useSyncExternalStore(subscribePending, () => (id ? pendingFor(threadId).find(p => p.id === id) ?? null : null))
}
