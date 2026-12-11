// Which machine an agent item card talks to: the machine that owns the thread the card sits in, never the
// machine the user happens to be at. Reads go through the away-tolerant client so a card on an away machine
// keeps its tool result; user actions use the throwing client so the error names the machine.
import type { AgentNoteResult, AgentTaskResult } from '../../../../packages/koko-client/src/agentItemTools.ts'
import { pinForeignOwner } from '../machines/federated.ts'
import { machineOfThreadId, requireThreadClient, threadClientOrNull } from '../state.ts'

/** The thread whose machine owns the item: the rendering thread, else the thread the tool result names. */
export function agentItemThreadId(result: AgentNoteResult | AgentTaskResult, threadId?: string): string | undefined {
  return threadId ?? result.createdByThread ?? (result.kind === 'note' ? result.threadId : null) ?? undefined
}
/** The client for card reads and change notifications: `null` while the owning machine is away (the card keeps its tool result). */
export function agentItemReadClient(threadId: string | undefined) {
  return threadClientOrNull(threadId)
}
/** The client for a card action (Undo, Restore, Open): throws the `OfflineError` naming the machine while it is away. */
export function agentItemActionClient(threadId: string | undefined) {
  return requireThreadClient(threadId)
}
/** Pin the item's owning machine so the notes/tasks stores keep routing it there across list reloads. */
export function pinAgentItemOwner(kind: 'note' | 'task', id: string, threadId: string | undefined) {
  pinForeignOwner(kind === 'note' ? 'notes' : 'tasks', id, threadId ? machineOfThreadId(threadId) : undefined)
}
