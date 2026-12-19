import { expect, test } from 'bun:test'
import { ChildLoads } from './childLoads.ts'

test('overlapping starts fetch every sibling with one trailing snapshot', async () => {
  const loads = new ChildLoads()
  const snapshots: number[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const read = async () => { snapshots.push(count); await gate }
  let count = 1
  const first = loads.run('parent', read)
  count = 2
  loads.run('parent', read)
  count = 3
  loads.run('parent', read)
  expect(snapshots).toEqual([1])
  release()
  await first
  expect(snapshots).toEqual([1, 3])
})
