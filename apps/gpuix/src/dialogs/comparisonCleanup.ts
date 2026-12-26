import type { Thread } from '../../../../packages/koko-client/src/types.ts'

type CleanupThread = Pick<Thread, 'id' | 'comparison_group_id' | 'worktree' | 'inbound' | 'subagent'> & { machineId?: string }

/**
 * The other runs of this thread's model comparison (#42) that still hold a
 * worktree on the same machine. Archived runs count: their folders are the
 * ones taking disk. Inbound mirrors and subagents never own cleanup here.
 */
export function comparisonWorktreeSiblings<T extends CleanupThread>(threads: readonly T[], threadId: string, machineId?: string): T[] {
  const owner = threads.find((thread) => thread.id === threadId && thread.machineId === machineId)
  if (!owner?.comparison_group_id) return []
  return threads.filter((thread) =>
    thread.id !== threadId &&
    thread.machineId === machineId &&
    thread.comparison_group_id === owner.comparison_group_id &&
    !!thread.worktree &&
    !thread.inbound &&
    !thread.subagent)
}

/**
 * Remove each sibling worktree in turn. One refusal never stops the rest:
 * the daemon only removes a clean, merged, unblocked folder when force is
 * off, so a kept folder still holds work its owner must look at first.
 */
export async function removeComparisonWorktrees(ids: readonly string[], removeOne: (threadId: string) => Promise<unknown>): Promise<{ removed: number; kept: number }> {
  let removed = 0
  let kept = 0
  for (const id of ids) {
    try { await removeOne(id); removed += 1 } catch { kept += 1 }
  }
  return { removed, kept }
}
