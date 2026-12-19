import { expect, test } from 'bun:test'
import { createRowDates } from './rowDates.ts'
import { calendarDateKey } from '../shared/lib/format.ts'

test('timestampInfo caches the local day key and epoch for repeated turn timestamps', () => {
  const dates = createRowDates(), turn = {}
  const morning = new Date(2026, 9, 1, 9, 15).toISOString()
  const first = dates.timestamp(turn, morning)
  expect(first.day).toBe(calendarDateKey(morning))
  expect(first.ms).toBe(Date.parse(morning))
  expect(dates.timestamp(turn, morning)).toBe(first)
  const nextDay = new Date(2026, 9, 2, 0, 5).toISOString()
  expect(dates.timestamp(turn, nextDay).day).not.toBe(first.day)
  const invalid = dates.timestamp(turn, 'not-a-date')
  expect(invalid.day).toBe('')
  expect(Number.isNaN(invalid.ms)).toBe(true)
})

test('a pause updates when the neighboring turn changes or crosses midnight', () => {
  const dates = createRowDates(), turn = {}
  const from = new Date(2026, 9, 1, 9, 0).toISOString()
  const sameDay = new Date(2026, 9, 1, 15, 0).toISOString()
  const nextDay = new Date(2026, 9, 2, 1, 0).toISOString()
  expect(dates.pause(turn, from, sameDay)).toBe('6 hours later')
  expect(dates.pause(turn, sameDay, sameDay)).toBeNull()
  expect(dates.pause(turn, from, sameDay)).toBe('6 hours later')
  expect(dates.pause(turn, from, nextDay)).toBeNull()
})
