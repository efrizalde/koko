export type ScheduleAction = { kind: 'run' | 'pause' | 'resume' | 'delete'; name: string; key?: string; landed?: boolean } | null

/** The pinned action only belongs to the open schedule when their full list keys match. */
export function openScheduleAction(action: ScheduleAction, openKey: string | null): ScheduleAction {
  return action?.key && action.key === openKey ? action : null
}

export function scheduleActionSpoken(action: ScheduleAction): string {
  if (!action) return ''
  if (action.landed) {
    if (action.kind === 'pause') return `${action.name} paused.`
    if (action.kind === 'resume') return `${action.name} resumed.`
    return ''
  }
  if (action.kind === 'run') return `Running ${action.name} now.`
  if (action.kind === 'pause') return `Pausing ${action.name}.`
  if (action.kind === 'resume') return `Resuming ${action.name}.`
  return `Deleting ${action.name}.`
}
