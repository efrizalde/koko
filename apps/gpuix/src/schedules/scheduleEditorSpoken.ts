export type ScheduleEditorAction = {
  kind: 'save' | 'create' | 'move' | 'repoint-moved' | 'repoint-new' | 'approve'
  name: string
  detail?: string
  landed?: boolean
} | null

export function scheduleEditorSpoken(action: ScheduleEditorAction, error = ''): string {
  const failure = error.trim()
  if (failure) return /[.!?]$/.test(failure) ? failure : `${failure}.`
  if (!action) return ''
  if (action.landed) {
    if (action.kind === 'save') return `${action.name} saved.`
    if (action.kind === 'repoint-moved') return `${action.name} continues on ${action.detail}.`
    if (action.kind === 'repoint-new') return `${action.name} will start a new thread.`
    return ''
  }
  if (action.kind === 'save') return `Saving ${action.name}.`
  if (action.kind === 'create') return `Creating ${action.name}.`
  if (action.kind === 'move') return `Moving ${action.name} to ${action.detail}.`
  if (action.kind === 'repoint-moved') return `Continuing ${action.name} on ${action.detail}.`
  if (action.kind === 'repoint-new') return `Starting a new thread for ${action.name}.`
  return `Approving ${action.name}.`
}
