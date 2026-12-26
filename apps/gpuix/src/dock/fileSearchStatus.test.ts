import { expect, test } from 'bun:test'
import { fileSearchSpoken } from './fileSearchStatus.ts'

test('browsing and whitespace stay silent, failure leaves the alert as the one source', () => {
  expect(fileSearchSpoken({ query: '', settledQuery: '', count: null, failed: false })).toBe('')
  expect(fileSearchSpoken({ query: '  ', settledQuery: '', count: null, failed: false })).toBe('')
  expect(fileSearchSpoken({ query: 'app', settledQuery: 'app', count: 3, failed: true })).toBe('')
})

test('the debounce and round trip speak searching, never the previous count', () => {
  expect(fileSearchSpoken({ query: 'app', settledQuery: '', count: null, failed: false })).toBe('Searching files.')
  expect(fileSearchSpoken({ query: 'apps', settledQuery: 'app', count: 3, failed: false })).toBe('Searching files.')
})

test('settled counts name the query, the cap, and the empty result', () => {
  expect(fileSearchSpoken({ query: ' app ', settledQuery: 'app', count: 1, failed: false })).toBe('1 file matches “app”.')
  expect(fileSearchSpoken({ query: 'app', settledQuery: 'app', count: 3, failed: false })).toBe('3 files match “app”.')
  expect(fileSearchSpoken({ query: 'app', settledQuery: 'app', count: 80, failed: false })).toBe('Showing 80 files matching “app”. More may be available.')
  expect(fileSearchSpoken({ query: 'zzz', settledQuery: 'zzz', count: 0, failed: false })).toBe('No files match “zzz”.')
})
