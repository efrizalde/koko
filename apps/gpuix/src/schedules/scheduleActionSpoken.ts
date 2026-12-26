export type ScheduleAction = { kind: 'run' | 'pause' | 'resume' | 'delete'; name: string; landed?: boolean } | null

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
