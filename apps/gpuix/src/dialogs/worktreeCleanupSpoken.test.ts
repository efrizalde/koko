import { expect, test } from 'bun:test'
import { worktreeCleanupSpoken } from './worktreeCleanupSpoken.ts'

const settled = {
  exists: true,
  clean: true,
  merged: true,
  blockers: [],
  ignored_files: 0,
}

test('worktree cleanup speaks removal and the settled inspection, silent beside Working and alerts', () => {
  expect(worktreeCleanupSpoken({ busy: false, failed: false, inspection: null })).toBe('')
  expect(worktreeCleanupSpoken({ busy: false, failed: true, inspection: settled })).toBe('')
  expect(worktreeCleanupSpoken({ busy: true, failed: false, inspection: settled })).toBe('Removing the worktree.')
  expect(worktreeCleanupSpoken({ busy: false, failed: false, inspection: settled })).toBe(
    'Source is clean. The branch is merged into the project checkout.',
  )
  expect(worktreeCleanupSpoken({
    busy: false,
    failed: false,
    inspection: { ...settled, clean: false, merged: false, blockers: ['Another thread is using this worktree'], ignored_files: 3 },
  })).toBe(
    'Source has changes. The branch has commits that are not merged into the project checkout. Another thread is using this worktree. 3 ignored files remain. Move deliverables or remove build output before continuing.',
  )
  expect(worktreeCleanupSpoken({ busy: false, failed: false, inspection: { ...settled, exists: false } })).toBe(
    'Worktree removed. The folder is removed. Your conversation and source recovery ref remain available.',
  )
})
