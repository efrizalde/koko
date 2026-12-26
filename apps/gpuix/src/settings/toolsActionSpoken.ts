// What a screen reader hears while a Tools action runs and when it lands
// (`Tools.tsx`). Turning the gateway or a server on or off only disables
// the switch, and starting a server only swaps its button for a spinner,
// so each action speaks by name while it runs and names the state it
// landed in. A failure clears the line: the problem alert on the page is
// its single spoken source. Nothing stands before the first action, so
// opening the page stays quiet and the search announcer keeps its own
// fact.
export type ToolsAction =
  | { kind: 'gateway'; enabled: boolean; done: boolean }
  | { kind: 'server'; name: string; enabled: boolean; done: boolean }
  | { kind: 'check'; name: string; statusLine?: string }

export function toolsActionSpoken(action: ToolsAction | null): string {
  if (!action) return ''
  if (action.kind === 'gateway') {
    return action.done
      ? `The MCP gateway is ${action.enabled ? 'on' : 'off'}.`
      : `Turning the MCP gateway ${action.enabled ? 'on' : 'off'}.`
  }
  if (action.kind === 'server') {
    return action.done
      ? `${action.name} is ${action.enabled ? 'on' : 'off'}.`
      : `Turning ${action.name} ${action.enabled ? 'on' : 'off'}.`
  }
  if (action.statusLine === undefined) return `Starting ${action.name}.`
  const line = action.statusLine.trim()
  return `${action.name}: ${line}${/[.!?]$/.test(line) ? '' : '.'}`
}
