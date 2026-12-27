/** The empty state's line, shared so speech and screen cannot drift. */
export const NO_LINKED_PULL_REQUEST = 'No pull request is linked to this branch.'

/**
 * Spoken summary for the Review pane. Loading stays silent beside the
 * Working row, a failed load stays silent beside its alert, and the
 * settled state names the linked pull request or the shared empty line.
 * `loaded` is false until this thread's own status lands, so a thread
 * switch never speaks the previous thread's result.
 */
export function reviewSpoken(loaded: boolean, failed: boolean, linked: { number: number; title: string } | null): string {
  if (!loaded || failed) return ''
  if (!linked) return NO_LINKED_PULL_REQUEST
  const title = linked.title.trim()
  return title ? `Pull request ${linked.number} linked. ${title}` : `Pull request ${linked.number} linked.`
}
