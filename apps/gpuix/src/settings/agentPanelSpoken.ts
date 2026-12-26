// What a screen reader hears while an agent panel action runs
// (`AcpAgents.tsx`). Saving a key or a command, removing a key,
// opening the sign-in terminal, and adding your own agent only swap
// the button for a spinner, so each action speaks by name while it
// runs. Settled stays silent: the result keeps its success or
// failure toast as the single spoken source, and opening a panel
// stays quiet.
export type AgentPanelAction =
  | { kind: 'key'; agent: string }
  | { kind: 'variable'; name: string; removing: boolean }
  | { kind: 'command'; agent: string }
  | { kind: 'terminal'; agent: string }
  | { kind: 'local'; name: string }

export function agentPanelSpoken(action: AgentPanelAction | null): string {
  if (!action) return ''
  switch (action.kind) {
    case 'key': return `Saving ${action.agent}’s key.`
    case 'variable': return `${action.removing ? 'Removing' : 'Saving'} ${action.name}.`
    case 'command': return `Saving ${action.agent}’s command.`
    case 'terminal': return `Opening the sign-in terminal for ${action.agent}.`
    case 'local': return `Adding ${action.name}.`
  }
}
