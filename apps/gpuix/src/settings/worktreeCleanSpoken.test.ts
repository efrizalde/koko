import { expect, test } from 'bun:test'
import { worktreeCleanSpoken } from './worktreeCleanSpoken.ts'

const idle = { title: 'Fix login', busy: false, freedLine: null, keptLines: [], snapshotNote: false }

test('worktree clean speaks busy and result by name, idle stays silent', () => {
  expect(worktreeCleanSpoken(idle)).toBe('')
  expect(worktreeCleanSpoken({ ...idle, busy: true }))
    .toBe('Cleaning build output in Fix login.')
  expect(worktreeCleanSpoken({
    ...idle,
    freedLine: 'Freed 1.2 GB.',
    keptLines: ['Kept target: in use by a running process.', 'Kept 2 more folders.'],
    snapshotNote: true,
  })).toBe('Fix login. Freed 1.2 GB. Kept target: in use by a running process. Kept 2 more folders. Time Machine snapshots can hold some of it until they expire.')
  expect(worktreeCleanSpoken({ ...idle, busy: true, freedLine: 'Freed 1.2 GB.' }))
    .toBe('Cleaning build output in Fix login.')
})
