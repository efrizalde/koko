import { describe, expect, test } from 'bun:test'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { initialHighlight, recordRecentThread, recentThreadStatus, stepHighlight, switcherEntries, type RecentThread } from './recentThreads.ts'

const entry = (id: string, machineId?: string): RecentThread => ({ id, machineId })
const thread = (id: string, status: Thread['status'] = 'idle') => ({ id, status }) as Thread

describe('recent thread order', () => {
  test('opening a thread moves it to the front without duplicating it', () => {
    let list = [entry('a'), entry('b'), entry('c')]
    list = recordRecentThread(list, entry('c'))
    expect(list.map((item) => item.id)).toEqual(['c', 'a', 'b'])
    list = recordRecentThread(list, entry('d'))
    expect(list.map((item) => item.id)).toEqual(['d', 'c', 'a', 'b'])
    // The front entry recording itself changes nothing, identity included.
    expect(recordRecentThread(list, entry('d'))).toBe(list)
  })

  test('the same id on two machines is two entries', () => {
    const list = recordRecentThread([entry('a'), entry('a', 'other')], entry('a', 'other'))
    expect(list).toEqual([entry('a', 'other'), entry('a')])
  })

  test('closed and archived threads drop out; the current thread leads even unrecorded', () => {
    const live = new Map([['a', thread('a')], ['b', thread('b', 'archived')], ['c', thread('c')]])
    const entries = switcherEntries([entry('b'), entry('gone'), entry('c')], entry('a'), (item) => live.get(item.id))
    expect(entries.map((item) => item.id)).toEqual(['a', 'c'])
  })

  test('highlight starts on the previous thread and wraps both ways', () => {
    const entries = [entry('a'), entry('b'), entry('c')]
    expect(initialHighlight(entries, true)).toBe(1)
    expect(initialHighlight([entry('a')], true)).toBe(-1)
    expect(initialHighlight(entries, false)).toBe(0)
    expect(initialHighlight([], false)).toBe(-1)
    expect(stepHighlight(entries, 2, 1)).toBe(0)
    expect(stepHighlight(entries, 0, -1)).toBe(2)
  })
})

describe('recent thread status', () => {
  test('words match the sidebar glyph and pending badge', () => {
    expect(recentThreadStatus(thread('a', 'running'), undefined, undefined)).toBe('Working')
    expect(recentThreadStatus(thread('a'), 'working', undefined)).toBe('Working')
    expect(recentThreadStatus(thread('a', 'awaiting-approval'), undefined, { own: 'question' })).toBe('Needs input')
    expect(recentThreadStatus(thread('a', 'awaiting-approval'), undefined, { own: 'approval' })).toBe('Pending approval')
    expect(recentThreadStatus(thread('a', 'awaiting-approval'), undefined, undefined)).toBe('Pending')
    expect(recentThreadStatus(thread('a', 'failed'), undefined, undefined)).toBe('Failed')
    expect(recentThreadStatus(thread('a'), 'monitoring', undefined)).toBe('Monitoring')
    expect(recentThreadStatus(thread('a'), undefined, undefined)).toBe('Done')
  })
})
