// Snoozing the open thread advances to the next active one from every entry
// point, palette included, wrapping past the last sidebar row.
import { expect, test } from 'bun:test'
import { snoozeAdvanceTarget } from '../../../../packages/koko-client/src/snooze.ts'

test('advance goes to the next active thread, wrapping past the last row', () => {
  expect(snoozeAdvanceTarget(['a', 'b', 'c'], 'a')).toBe('b')
  expect(snoozeAdvanceTarget(['a', 'b', 'c'], 'c')).toBe('a')
})

test('the only active thread stays, an absent current goes first', () => {
  expect(snoozeAdvanceTarget(['a'], 'a')).toBeNull()
  expect(snoozeAdvanceTarget([], 'a')).toBeNull()
  expect(snoozeAdvanceTarget(['a', 'b'], 'snoozed')).toBe('a')
})
