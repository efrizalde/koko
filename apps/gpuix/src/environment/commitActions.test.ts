import { describe, expect, test } from 'bun:test'
import type { GitStatus } from '../../../../packages/koko-client/src/types.ts'
import { aheadLabel, discardWarning, gitWriteBlocker, hasRemote, pushCancelledNotice, stageablePaths, stagedFiles, stashAgeLabel, unstageablePaths } from './commitActions.ts'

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
