import { descendantsOf } from '../../../../packages/koko-client/src/delegations.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'

export function isSideChat(thread: Thread) {
  const fork = thread.forked_from
  if (!fork) return false
  // Older daemons only recorded the source title and the launcher's generated name.
  return fork.side_chat ?? (fork.environment === 'local' && thread.title === `Side chat · ${fork.title}`)
}

function parentId(thread: Thread) {
  return thread.parent_thread_id ?? thread.forked_from?.thread_id ?? thread.quoted_from?.thread_id
}

/** Use one machine's listing, not the sidebar's merged, possibly reparented copies. */
export function lineageThreads(threads: readonly Thread[], ownerId: string, live: readonly Thread[] = []) {
  const byId = new Map<string, Thread>()
  for (const thread of threads) {
    if (!thread.inbound && thread.status !== 'archived') byId.set(thread.id, thread)
  }

  for (const child of live) {
    if (!child.parent_thread_id || child.inbound || child.status === 'archived') continue
    if ((byId.get(child.id)?.last_seq ?? -1) < child.last_seq) byId.set(child.id, child)
  }

  const ancestors: Thread[] = []
  const owner = byId.get(ownerId)
  const sideParent = owner && isSideChat(owner) ? byId.get(owner.forked_from!.thread_id) : undefined
  let current = byId.get(ownerId)
  while (current) {
    byId.delete(current.id)
    if (isSideChat(current)) break
    const id = parentId(current)
    current = id ? byId.get(id) : undefined
    if (current) ancestors.push(current)
  }

  const sideChats: Thread[] = []
  const branches: Thread[] = []
  const agents: Thread[] = []
  // Model-comparison siblings (#42): same group id, neither parent nor child.
  // Archiving one leaves the others listed and untouched.
  const siblings: Thread[] = []
  for (const thread of byId.values()) {
    if (isSideChat(thread)) {
      if (parentId(thread) === ownerId) sideChats.push(thread)
    } else if (owner?.comparison_group_id && thread.comparison_group_id === owner.comparison_group_id) siblings.push(thread)
    else if (thread.parent_thread_id) agents.push(thread)
    else if (parentId(thread) === ownerId) branches.push(thread)
  }
  siblings.sort((a, b) => a.created_at.localeCompare(b.created_at))
  return { sideChats, sideParent, ancestors, branches, siblings, agents: descendantsOf(agents, ownerId) }
}
