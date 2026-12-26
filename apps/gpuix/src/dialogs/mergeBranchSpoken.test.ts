import { expect, test } from 'bun:test'
import { mergeBranchSpoken } from './mergeBranchSpoken.ts'

const preview = {
  source_branch: 'feat/task',
  target_branch: 'main',
  message: 'Fast-forward. 3 commits will land on main.',
}

test('merge branch speaks preview, merging, and result, silent while checking', () => {
  expect(mergeBranchSpoken({ merging: null, preview: null, result: null })).toBe('')
  expect(mergeBranchSpoken({ merging: null, preview, result: null })).toBe(
    'feat/task into main. Fast-forward. 3 commits will land on main.',
  )
  expect(mergeBranchSpoken({
    merging: null,
    preview: {
      source_branch: 'feat/task',
      target_branch: 'release',
      message: 'This worktree has uncommitted changes. Commit or discard them first.',
    },
    result: null,
  })).toBe(
    'feat/task into release. This worktree has uncommitted changes. Commit or discard them first.',
  )
  expect(mergeBranchSpoken({
    merging: null,
    preview: {
      source_branch: 'feat/task',
      target_branch: null,
      message: 'There is no other local branch to merge into.',
    },
    result: null,
  })).toBe('feat/task. There is no other local branch to merge into.')
  expect(mergeBranchSpoken({
    merging: { source: 'feat/task', target: 'main' },
    preview,
    result: null,
  })).toBe('Merging feat/task into main.')
  expect(mergeBranchSpoken({
    merging: null,
    preview,
    result: { target_branch: 'main', head: 'abcdef123456', already_merged: false },
  })).toBe('Merged into main at abcdef1.')
  expect(mergeBranchSpoken({
    merging: null,
    preview,
    result: { target_branch: 'main', head: 'abcdef123456', already_merged: true },
  })).toBe('Already merged into main.')
})
