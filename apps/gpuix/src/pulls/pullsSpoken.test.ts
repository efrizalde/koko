import { expect, test } from 'bun:test'
import { pullsSpoken } from './pullsSpoken.ts'

const base = { query: 'fix', searching: false, results: 3, loaded: true, failed: false, capped: false, emptyText: 'No results for “fix”' }

test('a query speaks its result count, singular and plural', () => {
  expect(pullsSpoken(base)).toBe('3 pull requests.')
  expect(pullsSpoken({ ...base, results: 1 })).toBe('1 pull request.')
})

test('a capped list names that more may exist beyond the loaded page', () => {
  expect(pullsSpoken({ ...base, capped: true })).toBe('3 pull requests. More may be available.')
})

test('typing speaks searching instead of a stale count', () => {
  expect(pullsSpoken({ ...base, searching: true })).toBe('Searching pull requests.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(pullsSpoken({ ...base, results: 0 })).toBe(base.emptyText)
})

test('browsing, loading, and failure stay silent here', () => {
  expect(pullsSpoken({ ...base, query: '' })).toBe('')
  expect(pullsSpoken({ ...base, query: '  ' })).toBe('')
  expect(pullsSpoken({ ...base, loaded: false })).toBe('')
  expect(pullsSpoken({ ...base, failed: true })).toBe('')
})
