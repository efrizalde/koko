import { expect, test } from 'bun:test'
import { groupMentionSpoken } from './groupMentionSpoken.ts'

test('group mention picker spoken results', () => {
  expect(groupMentionSpoken({ query: '', members: 3, everyone: true })).toBe('')
  expect(groupMentionSpoken({ query: '  ', members: 3, everyone: true })).toBe('')
  expect(groupMentionSpoken({ query: 'Vega ', members: 1, everyone: false })).toBe('')
  expect(groupMentionSpoken({ query: 've', members: 2, everyone: false })).toBe('2 Pals match “ve”.')
  expect(groupMentionSpoken({ query: ' veg', members: 1, everyone: false })).toBe('1 Pal matches “veg”.')
  expect(groupMentionSpoken({ query: 'e', members: 2, everyone: true })).toBe('2 Pals and Everyone match “e”.')
  expect(groupMentionSpoken({ query: 'every', members: 0, everyone: true })).toBe('Everyone matches “every”.')
  expect(groupMentionSpoken({ query: 'zzz', members: 0, everyone: false })).toBe('No Pals match “zzz”.')
})
