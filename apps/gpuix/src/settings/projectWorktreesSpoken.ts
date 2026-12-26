/**
 * Spoken summary for a project's worktrees list. The Working row
 * already names the first load, so that state stays silent here. A
 * re-read over standing rows speaks reading instead of leaving a
 * stale count standing as current. The failed and empty lines are
 * the visible rows word for word, since neither carries a live role.
 */
export const WORKTREES_EMPTY_TITLE = 'No worktrees'
export const WORKTREES_EMPTY_BODY = 'Threads that use a worktree show here with the space they take.'
export const WORKTREES_FAILED_TITLE = 'Koko couldn’t list this project’s worktrees'
export const WORKTREES_FAILED_BODY = 'Reopen this page to try again.'

export function projectWorktreesSpoken(input: {
  loaded: boolean
  loading: boolean
  failed: boolean
  count: number
}): string {
  if (input.failed) return `${WORKTREES_FAILED_TITLE}. ${WORKTREES_FAILED_BODY}`
  if (!input.loaded) return ''
  if (input.loading) return 'Reading worktrees.'
  if (input.count === 0) return `${WORKTREES_EMPTY_TITLE}. ${WORKTREES_EMPTY_BODY}`
  return `Worktrees ready. ${input.count} ${input.count === 1 ? 'worktree' : 'worktrees'}.`
}
