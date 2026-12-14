import type { GitStatus } from '../../../../packages/koko-client/src/types.ts'

/**
 * Why commit and push pause, named rather than silent (#303): an agent run,
 * merge conflicts, a git operation in progress, or a detached HEAD. For a
 * group thread the first blocked member names itself. `null` when clear.
 */
export function gitWriteBlocker(git: GitStatus | null, threadStatus: string, group: boolean): string | null {
  if (threadStatus === 'running' || threadStatus === 'awaiting-approval') return 'An agent run is in progress. Commit and push pause until it finishes.'
  if (!git) return null
  const repos = group && git.repos?.length ? git.repos.filter(repo => repo.included && repo.is_git) : null
  if (repos) {
    for (const repo of repos) {
      const blocker = repoBlocker(repo)
      if (blocker) return `${repo.name}: ${blocker}`
    }
    return null
  }
  return git.is_git ? repoBlocker(git) : null
}

function repoBlocker(git: GitStatus): string | null {
  const conflicted = git.conflicted_files ?? 0
  if (conflicted > 0) return `${conflicted} ${conflicted === 1 ? 'file has' : 'files have'} merge conflicts. Resolve them first.`
  if (git.operation) return `A git ${git.operation} is in progress. Finish or abort it first.`
  if (!git.branch) return 'HEAD is detached, so there is no branch to commit to or push. Switch to a branch first.'
  return null
}

/** Staged files across the thread: the primary's, or every included member's. */
export function stagedFiles(git: GitStatus | null, group: boolean): number {
  if (!git) return 0
  if (group && git.repos?.length) return git.repos.filter(repo => repo.included).reduce((n, repo) => n + (repo.staged_files ?? 0), 0)
  return git.staged_files ?? 0
}

/** Whether any included repository has a remote to push to. */
export function hasRemote(git: GitStatus | null, group: boolean): boolean {
  if (!git) return false
  if (group && git.repos?.length) return git.repos.some(repo => repo.included && repo.is_git && (repo.remote || repo.remote_url))
  return !!(git.remote || git.remote_url)
}

/** The remote a push names in confirmations. */
export function pushRemote(git: GitStatus | null): string {
  return git?.remote || 'origin'
}

/** "3 ahead" wording for a commit left unpushed. */
export function aheadLabel(ahead: number): string {
  return ahead > 0 ? `↑${ahead} unpushed` : ''
}
