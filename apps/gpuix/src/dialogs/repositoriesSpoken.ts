// What a screen reader hears in the Repositories dialog
// (`Repositories.tsx`). The error, broken member, and removed lines
// landed as plain labels, and retry, cancel, dismiss, create, and add
// only swapped their buttons to a busy state, so those speak here. A
// pending problem keeps its alert and a cloning row keeps its spinner
// status, so neither speaks twice. Clone progress stays browsable, it
// moves every poll. Idle stays silent, rows stay browsable.
export type RepositoriesAction =
  | { kind: 'retrying' | 'creating' }
  | { kind: 'cancelling' | 'dismissing'; name: string }
  | { kind: 'adding'; count: number }

const sentence = (line: string) => {
  const trimmed = line.trim()
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

export function repositoriesSpoken(state: {
  error: string
  action: RepositoriesAction | null
  removedLine: string
  brokenLine: string
}): string {
  if (state.error.trim()) return sentence(state.error)
  const action = state.action
  if (action?.kind === 'retrying') return 'Trying again to add the repositories.'
  if (action?.kind === 'cancelling') return `Cancelling the clone of ${action.name}.`
  if (action?.kind === 'dismissing') return `Dismissing the failure for ${action.name}.`
  if (action?.kind === 'creating') return 'Creating the instruction files.'
  if (action?.kind === 'adding') return action.count === 1 ? 'Adding 1 repository.' : `Adding ${action.count} repositories.`
  if (state.removedLine) return sentence(state.removedLine)
  if (state.brokenLine) return sentence(state.brokenLine)
  return ''
}

export function addRepositoriesSpoken(state: {
  error: string
  action: RepositoriesAction | null
  loading: boolean
  settledLine: string
}): string {
  if (state.error.trim() || state.action) {
    return repositoriesSpoken({ error: state.error, action: state.action, removedLine: '', brokenLine: '' })
  }
  if (state.loading) return 'Looking for repositories.'
  return state.settledLine ? sentence(state.settledLine) : ''
}
