// Spoken result for the Changes file filters (#37). The repository segmented
// control announces its own selection, so browsing All stays silent; narrowing
// to one repository, filtering by path, or both speaks how many of the loaded
// changed files remain on screen.
export function diffFilesSpoken({ ready, shown, total, repository, pathFiltering }: {
  ready: boolean
  shown: number
  total: number
  repository: string | null
  pathFiltering: boolean
}): string {
  if (!ready || (!repository && !pathFiltering)) return ''
  return `${shown} of ${total} files shown${repository ? ` in ${repository.split('/').pop() ?? repository}` : ''}.`
}
