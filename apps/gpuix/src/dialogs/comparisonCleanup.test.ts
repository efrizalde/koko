import { describe, expect, test } from 'bun:test'
import { comparisonWorktreeSiblings, removeComparisonWorktrees } from './comparisonCleanup.ts'

const run = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, comparison_group_id: 'g1', worktree: { path: `/wt/${id}` }, ...extra }) as never

describe('comparison worktree cleanup', () => {
  test('lists only same machine siblings that still hold a worktree', () => {
    const threads = [
      run('owner'),
      run('sibling'),
      run('archived', { status: 'archived' }),
      run('gone', { worktree: null }),
      run('other-group', { comparison_group_id: 'g2' }),
      run('other-machine', { machineId: 'm2' }),
      run('mirror', { inbound: true }),
    ]
    expect(comparisonWorktreeSiblings(threads, 'owner').map((t: { id: string }) => t.id)).toEqual(['sibling', 'archived'])
  })

  test('an ordinary thread has no siblings to clean', () => {
    expect(comparisonWorktreeSiblings([run('owner', { comparison_group_id: null }), run('sibling')], 'owner')).toEqual([])
    expect(comparisonWorktreeSiblings([run('sibling')], 'missing')).toEqual([])
  })

  test('one kept folder does not stop the rest', async () => {
    const tried: string[] = []
    const result = await removeComparisonWorktrees(['a', 'b', 'c'], async (id) => {
      tried.push(id)
      if (id === 'b') throw new Error('source has changes')
    })
    expect(tried).toEqual(['a', 'b', 'c'])
    expect(result).toEqual({ removed: 2, kept: 1 })
  })
})
