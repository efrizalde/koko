import { expect, test } from 'bun:test'
import { commandHistorySpoken } from './commandHistorySpoken.ts'

const base = { total: null, cap: null, loading: false, failed: false, clearing: false }

test('the command history section speaks its count and clear state', () => {
  expect(commandHistorySpoken({ ...base, loading: true })).toBe('Reading command history.')
  expect(commandHistorySpoken({ ...base, failed: true })).toBe('Koko could not read the command history.')
  expect(commandHistorySpoken({ ...base, total: 0, cap: 5000 })).toBe('Command history ready. No recorded commands.')
  expect(commandHistorySpoken({ ...base, total: 1, cap: 5000 })).toBe('Command history ready. 1 of 5,000 recorded command kept on this computer.')
  expect(commandHistorySpoken({ ...base, total: 1234, cap: 5000 })).toBe('Command history ready. 1,234 of 5,000 recorded commands kept on this computer.')
  // A re-read replaces the standing count instead of leaving it current.
  expect(commandHistorySpoken({ ...base, total: 1234, cap: 5000, loading: true })).toBe('Reading command history.')
  // A failed re-read keeps the count the screen still shows.
  expect(commandHistorySpoken({ ...base, total: 1234, cap: 5000, failed: true })).toContain('1,234 of 5,000')
  expect(commandHistorySpoken({ ...base, total: 1234, cap: 5000, clearing: true })).toBe('Clearing command history.')
})
