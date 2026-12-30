import type { GitFileStatus, GitStatus } from '../../../../packages/koko-client/src/types.ts'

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

/**
 * Why stage, unstage, discard or stash pause, mirroring the daemon: an
 * agent run pauses all of them, and a git operation in progress pauses the
 * destructive ones. Staging a conflict resolution on a detached HEAD stays
 * allowed, so conflicts and detachment do not block here.
 */
export function stagingBlocker(git: GitStatus | null, threadStatus: string, destructive: boolean): string | null {
  if (threadStatus === 'running' || threadStatus === 'awaiting-approval') return 'An agent run is in progress. Staging pauses until it finishes.'
  if (destructive && git?.operation) return `A git ${git.operation} is in progress. Finish or abort it first.`
  return null
}

/**
 * One git write per repository at a time, shared across surfaces: a commit
 * started in the environment panel holds discard in the changes view for
 * the same thread and folder, and the hold reason shows where it applies.
 * Other threads and folders keep their own writes.
 */
const gitWrites = new Map<string, string>()
const gitWriteListeners = new Set<() => void>()

export function gitWriteKey(threadId: string, rootId?: string | null): string {
  return rootId ? `${threadId}\0${rootId}` : threadId
}

export function gitWriteHold(key: string): string | null {
  return gitWrites.get(key) ?? null
}

/** Start a write, or return null when this repository already has one running. The returned function ends the hold. */
export function beginGitWrite(key: string, action: string): (() => void) | null {
  if (gitWrites.has(key)) return null
  gitWrites.set(key, `${action} is running in this repository.`)
  for (const listener of gitWriteListeners) listener()
  return () => {
    gitWrites.delete(key)
    for (const listener of gitWriteListeners) listener()
  }
}

export function subscribeGitWrites(listener: () => void): () => void {
  gitWriteListeners.add(listener)
  return () => { gitWriteListeners.delete(listener) }
}

/**
 * A commit takes the staged set by default once anything is staged, so
 * shaping a commit is not undone by the commit button. With nothing staged
 * the one-click commit still takes everything.
 */
export function defaultIncludeUnstaged(staged: number): boolean {
  return staged === 0
}

/** A generated commit draft and the change set it describes (#109). */
export interface GeneratedDraft {
  message: string
  includeUnstaged: boolean
}

/**
 * Whether the commit form still shows a generated draft for a different
 * change set than the one now picked. Only an untouched draft is stale: a
 * message the person edited is theirs, whatever set it started from.
 */
export function draftIsStale(draft: GeneratedDraft | null, message: string, includeUnstaged: boolean): boolean {
  return !!draft && message === draft.message && includeUnstaged !== draft.includeUnstaged
}

/** The staged files by name, capped, for the commit form summary. */
export function stagedSummary(git: GitStatus | null, group: boolean): string | null {
  if (!git) return null
  const names = group && git.repos?.length
    ? git.repos.filter(repo => repo.included).flatMap(repo => unstageablePaths(repo.files).map(path => `${repo.name}: ${path}`))
    : unstageablePaths(git.files)
  const staged = stagedFiles(git, group)
  if (!staged) return null
  if (!names.length) return `${staged} staged ${staged === 1 ? 'file' : 'files'}`
  const shown = names.slice(0, 3).join(', ')
  return names.length > 3 ? `${shown}, and ${names.length - 3} more` : shown
}

/** What the commit form will commit, named before it runs. Null when nothing is staged. */
export function commitSummary(git: GitStatus | null, group: boolean, includeUnstaged: boolean, dirtyFiles: number): string | null {
  const staged = stagedSummary(git, group)
  if (!staged) return null
  return includeUnstaged
    ? `Commits all ${dirtyFiles} ${dirtyFiles === 1 ? 'file' : 'files'}, staged included: ${staged}`
    : `Commits staged only: ${staged}. Unstaged changes stay.`
}

/** "1 file" / "3 files" for a git file count. */
export function fileCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'file' : 'files'}`
}

/** Paths a Stage all / Unstage all would touch, from the per-file status. */
export function stageablePaths(files: GitFileStatus[] | undefined): string[] {
  return (files ?? []).filter(file => file.unstaged || file.untracked).map(file => file.path)
}
export function unstageablePaths(files: GitFileStatus[] | undefined): string[] {
  return (files ?? []).filter(file => file.staged).map(file => file.path)
}

/** What discarding one file loses, named for the confirmation. */
export function discardWarning(file: GitFileStatus): string {
  if (file.untracked) return `Delete untracked ${file.path}? It is not in git and cannot be recovered from there.`
  if (file.staged && !file.unstaged) return `Discard ${file.path}? Its changes are staged only; discarding removes them and returns the file to HEAD.`
  if (file.staged) return `Discard ${file.path}? Both its staged and unstaged changes are lost and the file returns to HEAD.`
  return `Discard ${file.path}? Its unstaged changes are lost and the file returns to HEAD.`
}

/** "3h ago" for a stash entry's creation time (unix seconds). */
export function stashAgeLabel(createdAt: number, nowMs: number): string {
  const seconds = Math.max(0, Math.floor(nowMs / 1000) - createdAt)
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`
  return `${Math.floor(seconds / 86400)}d ago`
}

/** What a cancelled push tells the person. Cancel stops the attempt, but
 * the remote may already have accepted it, so the words never claim the
 * branch is still only local. */
export function pushCancelledNotice(committed: boolean): { title: string; description: string } {
  return committed
    ? {
        title: 'Committed. Push cancelled',
        description: 'The commit is saved here. The remote may already have accepted the push, so check the counts before pushing again.',
      }
    : {
        title: 'Push cancelled',
        description: 'The remote may already have accepted it, so check the counts before pushing again.',
      }
}

/** How a click on a changed file edits the selection. */
export type FileSelectionClick = 'plain' | 'toggle' | 'range'

/**
 * The next selection after a click, in the visible order of one section.
 * Plain replaces, toggle flips one file, range takes every file between
 * the anchor and this one. The anchor moves on plain and toggle clicks
 * only, so repeated shift-clicks keep extending from the same file.
 */
export function nextFileSelection(order: string[], selected: ReadonlySet<string>, anchor: string | null, path: string, click: FileSelectionClick): { selected: Set<string>; anchor: string } {
  if (click === 'toggle') {
    const next = new Set(selected)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    return { selected: next, anchor: path }
  }
  if (click === 'range' && anchor && order.includes(anchor) && order.includes(path)) {
    const [from, to] = [order.indexOf(anchor), order.indexOf(path)].sort((a, b) => a - b)
    return { selected: new Set(order.slice(from, to + 1)), anchor }
  }
  return { selected: new Set([path]), anchor: path }
}

/** Drop selected paths that left the list, so a refresh never acts on a vanished file. */
export function pruneFileSelection(selected: ReadonlySet<string>, order: string[]): Set<string> {
  const live = new Set(order)
  return new Set([...selected].filter(path => live.has(path)))
}

/** What discarding several files loses, with the count named first. */
export function discardBatchWarning(files: GitFileStatus[]): string {
  const untracked = files.filter(file => file.untracked).length
  if (untracked === files.length) return files.length === 1
    ? 'Delete 1 untracked file? It is not in git and cannot be recovered from there.'
    : `Delete ${files.length} untracked files? They are not in git and cannot be recovered from there.`
  const base = files.length === 1
    ? 'Discard 1 file? Its changes are lost and the file returns to HEAD.'
    : `Discard ${files.length} files? Their changes are lost and the files return to HEAD.`
  return untracked ? `${base} ${untracked} untracked ${untracked === 1 ? 'file' : 'files'} will be deleted.` : base
}

/** Paths one batch verb acts on, from the selected files' statuses. A mixed staged and unstaged selection stages or unstages only its subset, so the label names that count. */
export function selectedBatchPaths(statuses: (GitFileStatus | undefined)[], kind: 'stage' | 'unstage' | 'discard'): string[] {
  return statuses
    .filter((status): status is GitFileStatus => !!status && (kind === 'stage' ? !!(status.unstaged || status.untracked) : kind === 'unstage' ? !!status.staged : true))
    .map(status => status.path)
}

/** A batch verb's label, with the acted count when it is a subset of the selection. */
export function batchVerbLabel(verb: string, acted: number, selected: number): string {
  return acted < selected ? `${verb} ${acted}` : verb
}

/**
 * The selection bar's blocker line, scoped to the verbs it blocks and
 * dropped when the Commit row above already names the same cause, so the
 * reason prints once. A discard-only blocker names Discard, since Stage
 * and Unstage beside it still work.
 */
export function selectionBlockerLine(all: string | null, discardOnly: string | null, shownAbove: string | null): string | null {
  const reason = all ?? discardOnly
  if (!reason) return null
  if (shownAbove && (reason === shownAbove || (reason.startsWith('An agent run') && shownAbove.startsWith('An agent run')))) return null
  return all ? reason : `Discard pauses. ${reason}`
}
