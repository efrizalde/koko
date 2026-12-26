/**
 * Spoken summary for the Agents pane. The loading skeleton carries no
 * status role, so loading speaks here. A failed load with nothing to show
 * stays silent beside its alert, and the settled line names the related
 * threads on screen by kind. The pane remounts per thread, so a switch
 * never speaks the previous thread's counts.
 */
export const AGENTS_OFFLINE_TITLE = 'Machine offline'
export const AGENTS_OFFLINE_BODY = 'Reconnect to see related threads.'
export const AGENTS_EMPTY_TITLE = 'No related threads yet'
export const AGENTS_EMPTY_BODY = 'Fork this thread or ask the agent to delegate work.'
const AGENTS_OFFLINE = `${AGENTS_OFFLINE_TITLE}. ${AGENTS_OFFLINE_BODY}`
const AGENTS_EMPTY = `${AGENTS_EMPTY_TITLE}. ${AGENTS_EMPTY_BODY}`

export type AgentsSpokenState = 'offline' | 'loading' | 'failed' | 'empty' | 'ready'

export function agentsSpoken(
  state: AgentsSpokenState,
  counts: { ancestors: number; branches: number; compare: number; agents: number; workflowTasks: number },
): string {
  if (state === 'offline') return AGENTS_OFFLINE
  if (state === 'loading') return 'Loading related threads.'
  if (state === 'failed') return ''
  if (state === 'empty') return AGENTS_EMPTY
  const parts: string[] = []
  const add = (count: number, one: string, many: string) => {
    if (count > 0) parts.push(`${count} ${count === 1 ? one : many}`)
  }
  add(counts.ancestors, 'ancestor', 'ancestors')
  add(counts.branches, 'branch', 'branches')
  add(counts.compare, 'compare thread', 'compare threads')
  add(counts.agents, 'agent', 'agents')
  add(counts.workflowTasks, 'workflow task', 'workflow tasks')
  return parts.length ? `Related threads ready. ${parts.join(', ')}.` : AGENTS_EMPTY
}
