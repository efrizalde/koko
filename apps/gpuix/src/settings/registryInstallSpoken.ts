// What a screen reader hears while an agent from the list installs, or
// the person's own copy of one is added (`AcpAgents.tsx`). Confirming
// only swaps the row or card button for a spinner, so the action speaks
// by name while it runs. Settled stays silent: opening the page stays
// quiet, the list is there to browse, and the result keeps its toast as
// the single spoken source.
export function registryInstallSpoken(state: { name: string; own: boolean } | null): string {
  if (!state) return ''
  return state.own ? `Adding ${state.name}.` : `Installing ${state.name}.`
}
