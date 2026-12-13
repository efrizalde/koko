import { descendantsOf } from '../../../../packages/koko-client/src/delegations.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'

function parentId(thread: Thread) {
  return thread.parent_thread_id ?? thread.forked_from?.thread_id ?? thread.quoted_from?.thread_id
}

/** Use one machine's listing, not the sidebar's merged, possibly reparented copies. */
export function lineageThreads(threads: readonly Thread[], ownerId: string) {
  const byId = new Map<string, Thread>()
  for (const thread of threads) {
    if (!thread.inbound && thread.status !== 'archived') byId.set(thread.id, thread)
  }

  const ancestors: Thread[] = []
  let current = byId.get(ownerId)
  while (current) {
    byId.delete(current.id)
    const id = parentId(current)
    current = id ? byId.get(id) : undefined
    if (current) ancestors.push(current)
  }

  const branches: Thread[] = []
  const agents: Thread[] = []
  for (const thread of byId.values()) {
    if (thread.parent_thread_id) agents.push(thread)
    else if (parentId(thread) === ownerId) branches.push(thread)
  }
  return { ancestors, branches, agents: descendantsOf(agents, ownerId) }
}
