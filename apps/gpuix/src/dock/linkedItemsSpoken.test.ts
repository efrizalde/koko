import { expect, test } from 'bun:test'
import { linkedItemsSpoken } from './linkedItemsSpoken.ts'

const base = { query: 'fix', noun: 'pull requests', results: 3, loaded: true, failed: false, more: false, emptyText: 'No matching pull requests' }

test('a query speaks its result count, singular and plural', () => {
  expect(linkedItemsSpoken(base)).toBe('3 pull requests.')
  expect(linkedItemsSpoken({ ...base, results: 1 })).toBe('1 pull request.')
  expect(linkedItemsSpoken({ ...base, noun: 'issues', results: 1, emptyText: 'No matching issues' })).toBe('1 issue.')
  expect(linkedItemsSpoken({ ...base, noun: 'issues', results: 2, emptyText: 'No matching issues' })).toBe('2 issues.')
})

test('more pages are named beside the count', () => {
  expect(linkedItemsSpoken({ ...base, noun: 'issues', more: true, emptyText: 'No matching issues' })).toBe('3 issues. More available.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(linkedItemsSpoken({ ...base, results: 0 })).toBe(base.emptyText)
})

test('browsing, loading, and failure stay silent here', () => {
  expect(linkedItemsSpoken({ ...base, query: '' })).toBe('')
  expect(linkedItemsSpoken({ ...base, query: '  ' })).toBe('')
  expect(linkedItemsSpoken({ ...base, loaded: false })).toBe('')
  expect(linkedItemsSpoken({ ...base, failed: true })).toBe('')
})
