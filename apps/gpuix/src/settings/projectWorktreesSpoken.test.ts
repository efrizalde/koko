import { describe, expect, test } from 'bun:test'
import { projectWorktreesSpoken } from './projectWorktreesSpoken.ts'

const none = { loaded: true, loading: false, failed: false, count: 0 }

describe('projectWorktreesSpoken', () => {
  test('first load stays silent beside the Working row, empty and failed speak the visible copy', () => {
    expect(projectWorktreesSpoken({ ...none, loaded: false, loading: true })).toBe('')
    expect(projectWorktreesSpoken(none))
      .toBe('No worktrees. Threads that use a worktree show here with the space they take.')
    expect(projectWorktreesSpoken({ ...none, loaded: false, failed: true }))
      .toBe('Koko couldn’t list this project’s worktrees. Reopen this page to try again.')
  })

  test('settled line names the count, singular and plural', () => {
    expect(projectWorktreesSpoken({ ...none, count: 1 })).toBe('Worktrees ready. 1 worktree.')
    expect(projectWorktreesSpoken({ ...none, count: 3 })).toBe('Worktrees ready. 3 worktrees.')
  })

  test('a re-read replaces a stale count, and failure replaces standing rows', () => {
    expect(projectWorktreesSpoken({ ...none, loading: true, count: 3 })).toBe('Reading worktrees.')
    expect(projectWorktreesSpoken({ ...none, loading: true, failed: true, count: 3 }))
      .toBe('Koko couldn’t list this project’s worktrees. Reopen this page to try again.')
  })
})
