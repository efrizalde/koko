import { expect, test } from 'bun:test'
import { mergeBranchSpoken } from './mergeBranchSpoken.ts'

const preview = { source_branch: 'feat/task', message: 'Fast-forward. 3 commits will land on main.' }

test('merge branch speaks preview, merging, and result, silent beside Working and alerts', () => {
  expect(mergeBranchSpoken({ failed: false, merging: null, preview: null, result: null })).toBe('')
  expect(mergeBranchSpoken({ failed: true, merging: null, preview, result: null })).toBe('')
  expect(mergeBranchSpoken({ failed: false, merging: null, preview, result: null })).toBe(
    'feat/task. Fast-forward. 3 commits will land on main.',
  )
  expect(mergeBranchSpoken({
    failed: false,
    merging: { source: 'feat/task', target: 'main' },
    preview,
    result: null,
  })).toBe('Merging feat/task into main.')
  expect(mergeBranchSpoken({
    failed: false,
    merging: null,
    preview,
    result: { target_branch: 'main', head: 'abcdef123456', already_merged: false },
  })).toBe('Merged into main at abcdef1.')
  expect(mergeBranchSpoken({
    failed: false,
    merging: null,
    preview,
    result: { target_branch: 'main', head: 'abcdef123456', already_merged: true },
  })).toBe('Already merged into main.')
})
