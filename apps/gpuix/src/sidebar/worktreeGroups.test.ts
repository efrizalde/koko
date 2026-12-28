import { expect, test } from 'bun:test'
import { worktreeClusters, worktreeOf } from './worktreeGroups.ts'

const thread = (id: string, worktree: { path: string; branch: string } | null, cwd = '/repo') => ({ id, worktree, cwd, parent_thread_id: null })
const row = (t: ReturnType<typeof thread>, depth = 0) => ({ thread: t, depth })

test('a project with no worktree threads is left as it is', () => {
  expect(worktreeClusters([row(thread('a', null)), row(thread('b', null))])).toBeNull()
})

test('threads of two worktrees form two labeled clusters, and main-checkout threads stay with the project', () => {
  const rows = [
    row(thread('a', { path: '/w/one', branch: 'koko/one' })),
    row(thread('child', null), 1),
    row(thread('b', null)),
    row(thread('c', { path: '/w/two', branch: '' })),
    row(thread('d', { path: '/w/one', branch: 'koko/one' })),
  ]
  const grouped = worktreeClusters(rows)!
  expect(grouped.main.map((r) => r.thread.id)).toEqual(['b'])
  expect(grouped.clusters.map((c) => [c.label, c.count, c.rows.map((r) => r.thread.id)])).toEqual([
    ['koko/one', 2, ['a', 'child', 'd']],
    ['two', 1, ['c']],
  ])
})

test('a worktree without a recorded path groups by its own folder, never a blank label', () => {
  expect(worktreeOf(thread('a', { path: '', branch: '' }, '/w/three/'))).toEqual({ key: '/w/three/', label: 'three' })
  expect(worktreeOf(thread('a', null))).toBeNull()
})
