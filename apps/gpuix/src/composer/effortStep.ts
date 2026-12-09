// Stepping reasoning effort from the composer's bar indicator: one level per
// wheel detent, clamped to the active model's levels. Trackpads emit a
// stream of small deltas with momentum, so deltas accumulate to a detent
// and a short refractory window after each step keeps one gesture from
// racing through every level.

/** Accumulated wheel travel (in deltaY units) that makes one detent. */
export const WHEEL_DETENT = 48
/** After a step, further wheel travel is ignored this long (momentum guard). */
export const STEP_REFRACTORY_MS = 140

/** The level `direction` steps from `current`, or null at the bound (or when the level is unknown). */
export function stepEffort(efforts: readonly string[], current: string | null, direction: 1 | -1): string | null {
  const index = current ? efforts.indexOf(current) : -1
  if (index < 0) return null
  const next = index + direction
  return next >= 0 && next < efforts.length ? efforts[next]! : null
}

export interface WheelState {
  accumulated: number
  /** When the last step fired; travel inside the refractory window is dropped. */
  lastStepAt: number
}

export const freshWheelState = (): WheelState => ({ accumulated: 0, lastStepAt: -Infinity })

/**
 * Feed one wheel delta: returns the step to take (+1 up a level for
 * scroll-up, -1 for scroll-down, 0 for none) and the next state. At most
 * one step per call, however large the delta.
 */
export function wheelStep(state: WheelState, deltaY: number, now: number): { step: 1 | -1 | 0; state: WheelState } {
  if (!deltaY || now - state.lastStepAt < STEP_REFRACTORY_MS) return { step: 0, state }
  const accumulated = state.accumulated + deltaY
  if (Math.abs(accumulated) < WHEEL_DETENT) return { step: 0, state: { ...state, accumulated } }
  return { step: accumulated < 0 ? 1 : -1, state: { accumulated: 0, lastStepAt: now } }
}

/** How many bars fill for `current` among `efforts` (0 when the level is unknown). */
export function filledBars(efforts: readonly string[], current: string | null): number {
  const index = current ? efforts.indexOf(current) : -1
  return index < 0 ? 0 : index + 1
}

/** The level a pointer at `fraction` (0..1 across the bars) previews, clamped to the ends. */
export function previewLevel(efforts: readonly string[], fraction: number): string | null {
  if (!efforts.length) return null
  const index = Math.min(efforts.length - 1, Math.max(0, Math.floor(fraction * efforts.length)))
  return efforts[index]!
}
