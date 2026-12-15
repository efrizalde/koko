import { describe, expect, test } from 'bun:test'
import type { GitStatus } from '../../../../packages/koko-client/src/types.ts'
import { aheadLabel, gitWriteBlocker, hasRemote, stagedFiles } from './commitActions.ts'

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

  test('ahead label only when unpushed', () => {
    expect(aheadLabel(3)).toBe('↑3 unpushed')
    expect(aheadLabel(0)).toBe('')
  })
})
