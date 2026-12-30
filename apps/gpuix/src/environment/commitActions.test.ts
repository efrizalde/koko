import { describe, expect, test } from 'bun:test'
import type { GitStatus } from '../../../../packages/koko-client/src/types.ts'
import { aheadLabel, beginGitWrite, commitSummary, defaultIncludeUnstaged, discardBatchWarning, draftIsStale, discardWarning, fileCountLabel, gitWriteBlocker, gitWriteHold, gitWriteKey, hasRemote, batchVerbLabel, nextFileSelection, pruneFileSelection, selectedBatchPaths, selectionBlockerLine, pushCancelledNotice, stageablePaths, stagedFiles, stagingBlocker, stashAgeLabel, unstageablePaths } from './commitActions.ts'

const git = (over: Partial<GitStatus> = {}): GitStatus => ({ is_git: true, branch: 'feat', dirty_files: 1, ahead: 0, behind: 0, ...over })

describe('gitWriteBlocker', () => {
  test('names an agent run, conflicts, an operation and a detached HEAD', () => {
    expect(gitWriteBlocker(git(), 'running', false)).toContain('agent run')
    expect(gitWriteBlocker(git({ conflicted_files: 2 }), 'idle', false)).toContain('2 files have merge conflicts')
    expect(gitWriteBlocker(git({ operation: 'rebase' }), 'idle', false)).toContain('rebase is in progress')
    expect(gitWriteBlocker(git({ branch: null }), 'idle', false)).toContain('detached')
    expect(gitWriteBlocker(git(), 'idle', false)).toBeNull()
  })

  test('a group names the blocked member and ignores excluded ones', () => {
    const grouped = git({
      repos: [
        { repo: 'api', name: 'api', included: true, status: 'ok', ...git() },
        { repo: 'web', name: 'web', included: true, status: 'ok', ...git({ branch: null }) },
        { repo: 'docs', name: 'docs', included: false, status: 'ok', ...git({ conflicted_files: 1 }) },
      ],
    })
    expect(gitWriteBlocker(grouped, 'idle', true)).toContain('web: HEAD is detached')
    expect(stagedFiles(git({ repos: [{ repo: 'api', name: 'api', included: true, status: 'ok', ...git({ staged_files: 2 }) }] }), true)).toBe(2)
    expect(hasRemote(grouped, true)).toBe(false)
    expect(hasRemote(git({ remote: 'origin' }), false)).toBe(true)
  })

  test('stageable paths and discard warnings name what is lost', () => {
    const files = [
      { path: 'a.txt', staged: true },
      { path: 'b.txt', unstaged: true },
      { path: 'c.txt', untracked: true },
      { path: 'd.txt', staged: true, unstaged: true },
    ]
    expect(stageablePaths(files)).toEqual(['b.txt', 'c.txt', 'd.txt'])
    expect(unstageablePaths(files)).toEqual(['a.txt', 'd.txt'])
    expect(discardWarning(files[0]!)).toContain('staged only')
    expect(discardWarning(files[2]!)).toContain('Delete untracked c.txt')
    expect(discardWarning(files[3]!)).toContain('staged and unstaged')
    expect(stashAgeLabel(1000, 1000_000)).toBe('just now')
    expect(stashAgeLabel(1000, (1000 + 7200) * 1000)).toBe('2h ago')
    expect(stashAgeLabel(1000, (1000 + 172800) * 1000)).toBe('2d ago')
  })

  test('ahead label only when unpushed', () => {
    expect(aheadLabel(3)).toBe('↑3 unpushed')
    expect(aheadLabel(0)).toBe('')
  })
})

describe('pushCancelledNotice', () => {
  test('never claims the remote stayed clean', () => {
    expect(pushCancelledNotice(false).title).toBe('Push cancelled')
    expect(pushCancelledNotice(false).description).toContain('may already have accepted')
    expect(pushCancelledNotice(true).title).toContain('Committed')
    expect(pushCancelledNotice(true).description).toContain('may already have accepted')
    expect(pushCancelledNotice(true).description).toContain('saved here')
  })
})

describe('staged commit scope', () => {
  test('commits staged only by default once anything is staged', () => {
    expect(defaultIncludeUnstaged(0)).toBe(true)
    expect(defaultIncludeUnstaged(2)).toBe(false)
  })

  test('the summary names the staged set and what stays behind', () => {
    const status = git({ staged_files: 4, files: [
      { path: 'a.txt', staged: true },
      { path: 'b.txt', staged: true, unstaged: true },
      { path: 'c.txt', staged: true },
      { path: 'd.txt', staged: true },
      { path: 'e.txt', unstaged: true },
    ] })
    expect(commitSummary(status, false, false, 5)).toBe('Commits staged only: a.txt, b.txt, c.txt, and 1 more. Unstaged changes stay.')
    expect(commitSummary(status, false, true, 5)).toContain('Commits all 5 files, staged included: a.txt')
    expect(commitSummary(git({ staged_files: 0, files: [] }), false, true, 1)).toBeNull()
    expect(commitSummary(git({ staged_files: 2 }), false, false, 3)).toBe('Commits staged only: 2 staged files. Unstaged changes stay.')
  })

  test('a group summary names each repository', () => {
    const grouped = git({ repos: [
      { repo: 'api', name: 'api', included: true, status: 'ok', ...git({ staged_files: 1, files: [{ path: 'a.txt', staged: true }] }) },
      { repo: 'web', name: 'web', included: false, status: 'ok', ...git({ staged_files: 1, files: [{ path: 'b.txt', staged: true }] }) },
    ] })
    expect(commitSummary(grouped, true, false, 2)).toBe('Commits staged only: api: a.txt. Unstaged changes stay.')
  })
})

describe('git write holds', () => {
  test('one write per repository, other repositories keep working', () => {
    const main = gitWriteKey('thread-1')
    const folder = gitWriteKey('thread-1', 'root-1')
    const end = beginGitWrite(main, 'Commit')
    expect(end).not.toBeNull()
    expect(gitWriteHold(main)).toBe('Commit is running in this repository.')
    expect(beginGitWrite(main, 'Discard')).toBeNull()
    const endFolder = beginGitWrite(folder, 'Discard')
    expect(endFolder).not.toBeNull()
    end!()
    expect(gitWriteHold(main)).toBeNull()
    endFolder!()
    expect(gitWriteHold(folder)).toBeNull()
  })

  test('staging pauses for an agent run, destructive actions also for a git operation', () => {
    expect(stagingBlocker(git(), 'running', false)).toContain('agent run')
    expect(stagingBlocker(git({ operation: 'rebase' }), 'idle', false)).toBeNull()
    expect(stagingBlocker(git({ operation: 'rebase' }), 'idle', true)).toContain('rebase is in progress')
    expect(stagingBlocker(git({ conflicted_files: 1, branch: null }), 'idle', true)).toBeNull()
  })
})

describe('file selection', () => {
  const order = ['a.txt', 'b.txt', 'c.txt', 'd.txt']
  test('plain replaces, toggle flips, range spans from the anchor either way', () => {
    const plain = nextFileSelection(order, new Set(['a.txt', 'b.txt']), 'a.txt', 'c.txt', 'plain')
    expect([...plain.selected]).toEqual(['c.txt'])
    expect(plain.anchor).toBe('c.txt')
    const toggled = nextFileSelection(order, plain.selected, plain.anchor, 'a.txt', 'toggle')
    expect([...toggled.selected].sort()).toEqual(['a.txt', 'c.txt'])
    expect([...nextFileSelection(order, toggled.selected, toggled.anchor, 'a.txt', 'toggle').selected]).toEqual(['c.txt'])
    const range = nextFileSelection(order, new Set(['c.txt']), 'c.txt', 'a.txt', 'range')
    expect([...range.selected]).toEqual(['a.txt', 'b.txt', 'c.txt'])
    expect(range.anchor).toBe('c.txt')
    expect([...nextFileSelection(order, new Set(), null, 'b.txt', 'range').selected]).toEqual(['b.txt'])
  })
  test('prune drops vanished paths and the batch warning names the count', () => {
    expect([...pruneFileSelection(new Set(['a.txt', 'gone.txt']), order)]).toEqual(['a.txt'])
    expect(discardBatchWarning([{ path: 'a.txt', unstaged: true }, { path: 'b.txt', staged: true }])).toContain('Discard 2 files?')
    expect(discardBatchWarning([{ path: 'a.txt', unstaged: true }, { path: 'b.txt', untracked: true }])).toContain('1 untracked file will be deleted')
    expect(discardBatchWarning([{ path: 'a.txt', untracked: true }, { path: 'b.txt', untracked: true }])).toContain('Delete 2 untracked files?')
    expect(fileCountLabel(1)).toBe('1 file')
    expect(fileCountLabel(0)).toBe('0 files')
    expect(fileCountLabel(3)).toBe('3 files')
    expect(discardBatchWarning([{ path: 'a.txt', unstaged: true }])).toBe('Discard 1 file? Its changes are lost and the file returns to HEAD.')
    expect(discardBatchWarning([{ path: 'a.txt', untracked: true }])).toContain('Delete 1 untracked file?')
  })
})

describe('batch subsets and blocker scope', () => {
  const mixed = [{ path: 'a.txt', unstaged: true }, { path: 'b.txt', staged: true }, { path: 'c.txt', staged: true, unstaged: true }, undefined]
  test('stage and unstage act on their subset, discard on every known status', () => {
    expect(selectedBatchPaths(mixed, 'stage')).toEqual(['a.txt', 'c.txt'])
    expect(selectedBatchPaths(mixed, 'unstage')).toEqual(['b.txt', 'c.txt'])
    expect(selectedBatchPaths(mixed, 'discard')).toEqual(['a.txt', 'b.txt', 'c.txt'])
    expect(batchVerbLabel('Stage', 2, 3)).toBe('Stage 2')
    expect(batchVerbLabel('Stage', 3, 3)).toBe('Stage')
  })
  test('the blocker line scopes to discard and never repeats the Commit row', () => {
    const operation = 'A git merge is in progress. Finish or abort it first.'
    expect(selectionBlockerLine(null, operation, operation)).toBeNull()
    expect(selectionBlockerLine(null, operation, '2 files have merge conflicts. Resolve them first.')).toBe(`Discard pauses. ${operation}`)
    expect(selectionBlockerLine('This thread is read only.', null, null)).toBe('This thread is read only.')
    expect(selectionBlockerLine('An agent run is in progress. Staging pauses until it finishes.', null, 'An agent run is in progress. Commit and push pause until it finishes.')).toBeNull()
    expect(selectionBlockerLine(null, null, operation)).toBeNull()
  })
})

describe('generated commit draft set', () => {
  const draft = { message: 'fix: staged part', includeUnstaged: false }
  test('an untouched draft goes stale when the picked set changes', () => {
    expect(draftIsStale(draft, 'fix: staged part', true)).toBe(true)
    expect(draftIsStale(draft, 'fix: staged part', false)).toBe(false)
  })
  test('an edited message is never stale, and no draft is never stale', () => {
    expect(draftIsStale(draft, 'fix: staged part, edited', true)).toBe(false)
    expect(draftIsStale(null, '', true)).toBe(false)
  })
})
