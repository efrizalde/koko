// Work capsules above the composer (#292, second slice): the thread state a
// person looks for while typing, as one quiet row over the input. Only state
// with no other at-rest home gets a capsule. Running tasks, subagents and the
// queue already ride in the composer footer toggle, and the running turn's
// plan already has its strip in the request stack, so neither repeats here.
// The goal moves here from the header chip, and the plan keeps a capsule for
// the times its strip is gone (the turn ended, or a request holds the stack)
// while steps remain. A finished plan leaves the row: thread details keep it.
//
// This module is the pure half: which capsules show, and what they read.
// `WorkCapsules.tsx` renders them, `transcript/Requests.tsx` feeds them.

export interface WorkCapsuleState {
  /** The thread goal text, when a goal is set. */
  goalText: string | null
  /** The goal is paused, so it reads muted with its state named. */
  goalPaused: boolean
  /** Plan steps done and total, from the latest plan in the transcript. */
  planDone: number
  planTotal: number
  /** The plan strip is on screen, so a plan capsule would repeat it. */
  planShowing: boolean
}

export interface WorkCapsule {
  kind: 'goal' | 'plan'
  /** The short face of the capsule. */
  label: string
  /** The whole reading, for the tooltip and the accessible name. */
  spoken: string
  /** Reads quieter than the rest of the row, for a paused goal. */
  muted?: boolean
}

export function workCapsules(state: WorkCapsuleState): WorkCapsule[] {
  const capsules: WorkCapsule[] = []
  if (state.goalText) {
    capsules.push({
      kind: 'goal',
      label: state.goalPaused ? `Paused · ${state.goalText}` : state.goalText,
      spoken: state.goalPaused ? `Paused goal: ${state.goalText}` : `Goal: ${state.goalText}`,
      muted: state.goalPaused,
    })
  }
  if (!state.planShowing && state.planTotal > 0 && state.planDone < state.planTotal) {
    capsules.push({
      kind: 'plan',
      label: `Plan ${state.planDone}/${state.planTotal}`,
      spoken: `Plan, ${state.planDone} of ${state.planTotal} done. Show tasks`,
    })
  }
  return capsules
}
