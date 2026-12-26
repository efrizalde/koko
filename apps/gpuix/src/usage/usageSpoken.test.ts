import { expect, test } from 'bun:test'
import { usageSpoken } from './usageSpoken.ts'

const base = {
  narrowed: true,
  loading: false,
  hasData: true,
  failed: false,
  turns: 12,
  rows: 3,
  group: 'model',
  periodPhrase: 'in the last 30 days',
  providerName: '',
  emptyText: 'No activity in the last 30 days',
}

test('the default view, a failure, and a first load stay silent', () => {
  expect(usageSpoken({ ...base, narrowed: false })).toBe('')
  expect(usageSpoken({ ...base, failed: true })).toBe('')
  expect(usageSpoken({ ...base, loading: true, hasData: false })).toBe('')
  expect(usageSpoken({ ...base, turns: null })).toBe('')
})

test('loading stands in for the stale frame, then the settled count speaks', () => {
  expect(usageSpoken({ ...base, loading: true })).toBe('Loading usage.')
  expect(usageSpoken(base)).toBe('12 turns in the last 30 days. 3 models shown.')
  expect(usageSpoken({ ...base, turns: 1, rows: 1, group: 'provider', providerName: 'Codex', periodPhrase: 'all time' }))
    .toBe('1 turn for Codex all time. 1 agent shown.')
  expect(usageSpoken({ ...base, rows: 0 })).toBe('12 turns in the last 30 days.')
})

test('an empty narrowed view speaks the empty line', () => {
  expect(usageSpoken({ ...base, turns: 0, rows: 0 })).toBe('No activity in the last 30 days')
})
