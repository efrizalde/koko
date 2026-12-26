// What a screen reader hears in the Remove worktree dialog
// (`WorktreeCleanup.tsx`). Checking keeps its Working status row and a
// failure keeps its problem alert, so this stays silent beside both.
// The settled inspection, any blockers, and the removed state landed as
// plain labels, and removing only swapped the button label, so those
// speak here from the same values the dialog renders.
export interface WorktreeCleanupInspection {
  exists: boolean
  clean: boolean
  merged: boolean
  blockers: string[]
  ignored_files: number
}

const sentence = (line: string) => {
  const trimmed = line.trim()
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

export function worktreeCleanupSpoken(input: {
  busy: boolean
  failed: boolean
  inspection: WorktreeCleanupInspection | null
}): string {
  if (input.busy) return 'Removing the worktree.'
  if (input.failed || !input.inspection) return ''
  const { inspection } = input
  if (!inspection.exists) {
    return 'Worktree removed. The folder is removed. Your conversation and source recovery ref remain available.'
  }
  const lines = [
    inspection.clean ? 'Source is clean.' : 'Source has changes.',
    inspection.merged
      ? 'The branch is merged into the project checkout.'
      : 'The branch has commits that are not merged into the project checkout.',
    ...inspection.blockers.map(sentence),
  ]
  if (inspection.ignored_files > 0) {
    lines.push(`${inspection.ignored_files} ignored files remain. Move deliverables or remove build output before continuing.`)
  }
  return lines.join(' ')
}
