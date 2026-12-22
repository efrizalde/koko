import type { RuntimeTaskStatus, Thread } from '../../../../packages/koko-client/src/types.ts'
import { subagentPhase, subagentPhaseWord, subagentThreadPhase } from '../../../../packages/koko-client/src/subagents.ts'

// Native launches can end without a child thread. A tracked task takes precedence
// over the launch acknowledgement while the provider continues in the background.
export function nativeLaunchState(thread?: Thread, status?: RuntimeTaskStatus, call?: { complete: boolean; isError: boolean } | null) {
  if (thread?.subagent) return { phase: subagentThreadPhase(thread), word: subagentPhaseWord(thread) }
  const phase = status ? subagentPhase(status) : !call?.complete ? 'working' : call.isError ? 'failed' : 'done'
  return { phase, word: phase } as const
}
