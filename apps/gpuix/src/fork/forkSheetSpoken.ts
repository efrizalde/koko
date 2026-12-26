// What a screen reader hears in the Fork and Continue sheet (`ForkSheet.tsx`).
// Writing the hand-off note only changed the field placeholder, checking the
// target machine's agents and asking where it keeps projects landed as plain
// hints, and forking or moving only spun the confirm button, so the waits
// speak here by machine name and the running action speaks by the name
// pinned at press. The note landing speaks ready once the waits clear.
// Failures and the no-agent warning keep their alerts as their single
// spoken source, and success keeps its toast, so the busy line is the
// sheet's last word. Idle stays silent, the choices stay browsable.
export interface ForkSheetSpokenState {
  /** The running fork or move, named at press, or null. */
  action: string | null
  /** The hand-off note is still being written. */
  writing: boolean
  /** Machine whose agents are being checked, or null. */
  checkingAgents: string | null
  /** Machine being asked where it keeps projects, or null. */
  asking: string | null
  /** The hand-off note landed without an error. */
  noteReady: boolean
}

export function forkSheetSpoken(state: ForkSheetSpokenState): string {
  if (state.action) return state.action
  const waits = [
    state.writing ? 'Writing the hand-off note.' : null,
    state.checkingAgents ? `Checking which agents ${state.checkingAgents} has.` : null,
    state.asking ? `Asking ${state.asking} where it keeps projects.` : null,
  ].filter(Boolean)
  if (waits.length) return waits.join(' ')
  return state.noteReady ? 'Hand-off note ready.' : ''
}
