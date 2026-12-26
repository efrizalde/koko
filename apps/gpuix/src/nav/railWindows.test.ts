import { expect, test } from 'bun:test'
import { railWindows } from './railWindows.ts'

const now = Date.parse('2026-12-26T12:00:00Z')
const limit = (name: string, used: number, window: number) => ({ name, used_percent: used, window_minutes: window, resets_at: null })

test('a provider with only a weekly limit fills the whole ring', () => {
  expect(railWindows([limit('Weekly', 1, 10080)], now)).toEqual([{ half: undefined, label: '', used: 1 }])
})

test('a provider with only a 5h limit fills the whole ring', () => {
  expect(railWindows([limit('5 hours', 20, 300)], now)).toEqual([{ half: undefined, label: '', used: 20 }])
})

test('5h and weekly limits still split the ring', () => {
  expect(railWindows([limit('5 hours', 20, 300), limit('Weekly', 40, 10080)], now)).toEqual([
    { half: 'top', label: '5h', used: 20 },
    { half: 'bottom', label: 'Weekly', used: 40 },
  ])
})

test('limits that are neither 5h nor weekly still fill the whole ring', () => {
  expect(railWindows([limit('Monthly', 15, 43200)], now)).toEqual([{ half: undefined, label: '', used: 15 }])
})
