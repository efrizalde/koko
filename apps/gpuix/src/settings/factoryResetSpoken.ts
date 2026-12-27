export type FactoryResetState = {
  running: boolean
  /** The phase line the busy button shows, once the run names one. */
  phaseLabel: string | null
  error: string | null
}

/**
 * Spoken line for the Reset Koko dialog. The phase swaps on the busy
 * button and the failure line under the field are plain text with no
 * live role, so the announcer is their single spoken source. Opening
 * the dialog and moving to the type step stay silent here: focus
 * lands on the dialog and then the field, which name themselves.
 */
export function factoryResetSpoken({ running, phaseLabel, error }: FactoryResetState): string {
  if (error) return /[.!?]$/.test(error) ? error : `${error}.`
  if (!running) return ''
  return phaseLabel ?? 'Erasing everything and restarting Koko.'
}
