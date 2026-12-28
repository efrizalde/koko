import { expect, test } from 'bun:test'
import { slashSpoken } from './slashSpoken.ts'

test('slash menu spoken results', () => {
  const emptyText = 'No blocks match “zzz”'
  expect(slashSpoken({ query: '', count: 10, emptyText })).toBe('')
  expect(slashSpoken({ query: '  ', count: 10, emptyText })).toBe('')
  expect(slashSpoken({ query: 'head', count: 3, emptyText })).toBe('3 blocks match “head”.')
  expect(slashSpoken({ query: ' check ', count: 1, emptyText })).toBe('1 block matches “check”.')
  expect(slashSpoken({ query: 'zzz', count: 0, emptyText })).toBe(emptyText)
})
