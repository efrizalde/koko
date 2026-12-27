// Spoken line for cleaning one worktree in Settings, Projects. The
// busy button and the freed and kept lines under the row are plain
// visuals with no live role, so pressing Clean build output announced
// nothing while it ran or when the result landed. A failed clean
// keeps its toast as the single spoken source, so no result here is
// silent. Measuring and the settled size stay silent too, the
// worktrees list result names the rows and sizes would chatter.
export function worktreeCleanSpoken(input: {
  title: string
  busy: boolean
  freedLine: string | null
  keptLines: readonly string[]
  snapshotNote: boolean
}): string {
  if (input.busy) return `Cleaning build output in ${input.title}.`
  if (!input.freedLine) return ''
  const lines = [input.freedLine, ...input.keptLines]
  if (input.snapshotNote) lines.push('Time Machine snapshots can hold some of it until they expire.')
  return `${input.title}. ${lines.join(' ')}`
}
