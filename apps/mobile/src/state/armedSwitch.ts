// The armed harness switch a thread screen has seen (#218), by thread.
// Picking another harness arms it for the next send; leaving the thread
// without sending lapses exactly that arm (`threads.target.lapse_armed`),
// conditional on its identity so a pick made after reopening is never
// cancelled by the earlier close. A same-harness pending pick (#496)
// carries no identity and survives leaving, as before.
import type { ThreadTargetState } from "./protocol";

const armed = new Map<string, string>();

/** Remember the arm a target read or pick just reported; a state with no arm forgets it. */
export function rememberArmedSwitch(threadId: string, state: ThreadTargetState | null | undefined) {
  if (state?.armed_switch_id) armed.set(threadId, state.armed_switch_id);
  else if (state) armed.delete(threadId);
}

/** The arm to lapse as the thread screen closes, forgotten either way. */
export function takeArmedSwitch(threadId: string): string | null {
  const id = armed.get(threadId) ?? null;
  armed.delete(threadId);
  return id;
}
