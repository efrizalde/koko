// What a screen reader hears while an added agent updates, installs
// again, or is removed (`AcpAgents.tsx`). The row only swaps its button
// for a spinner, so the action speaks by name while it runs. Settled
// stays silent: opening the page stays quiet across every row, the
// status line is there to browse, and the result keeps its toast as
// the single spoken source.
export type AddedAgentAction = 'update' | 'reinstall' | 'remove'

export function addedAgentSpoken(state: { name: string; action: AddedAgentAction | null }): string {
  switch (state.action) {
    case 'update': return `Updating ${state.name}.`
    case 'reinstall': return `Installing ${state.name} again.`
    case 'remove': return `Removing ${state.name}.`
    default: return ''
  }
}
