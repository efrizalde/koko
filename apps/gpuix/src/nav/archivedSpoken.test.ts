import { expect, test } from 'bun:test'
import { archivedSpoken } from './archivedSpoken.ts'

const emptyText = 'No archived threads match these filters'
const base = { narrowed: true, searching: false, failed: false, results: 3, moreAvailable: false, emptyText }

test('a narrowed search speaks its result count, singular and plural', () => {
  expect(archivedSpoken({ ...base, results: 1 })).toBe('1 result.')
  expect(archivedSpoken(base)).toBe('3 results.')
  expect(archivedSpoken({ ...base, moreAvailable: true })).toBe('3 results. More available.')
})

test('searching speaks before the count lands', () => {
  expect(archivedSpoken({ ...base, searching: true })).toBe('Searching archived threads.')
  expect(archivedSpoken({ ...base, results: null })).toBe('Searching archived threads.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(archivedSpoken({ ...base, results: 0 })).toBe(emptyText)
})

test('a failed search stays silent here, the problem state alerts', () => {
  expect(archivedSpoken({ ...base, failed: true, results: null })).toBe('')
})

test('browsing the plain archive list stays silent', () => {
  expect(archivedSpoken({ ...base, narrowed: false })).toBe('')
  expect(archivedSpoken({ ...base, narrowed: false, searching: true, results: null })).toBe('')
  expect(archivedSpoken({ ...base, narrowed: false, results: 0 })).toBe('')
})
