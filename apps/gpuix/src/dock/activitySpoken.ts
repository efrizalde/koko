/** The empty state's title and detail, shared so speech and screen cannot drift. */
export const NO_BACKGROUND_WORK = 'No background work'
export const NO_BACKGROUND_WORK_DETAIL = 'Agents and processes started by this thread appear here.'

/**
 * Spoken summary for the Activity pane. Loading speaks because the pane
 * shows no loading row, a failed load with no rows stays silent beside
 * its alert, and settled rows speak counts by section so a task
 * settling from Active to Recent re-announces.
 */
export function activitySpoken(loaded: boolean, failed: boolean, active: number, recent: number): string {
  if (!loaded) return 'Loading background work.'
  const total = active + recent
  if (total === 0) return failed ? '' : `${NO_BACKGROUND_WORK}. ${NO_BACKGROUND_WORK_DETAIL}`
  const parts = [active ? `${active} active` : '', recent ? `${recent} recent` : ''].filter(Boolean)
  return `${total} background ${total === 1 ? 'task' : 'tasks'}. ${parts.join(', ')}.`
}
