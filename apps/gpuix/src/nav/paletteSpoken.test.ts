import { expect, test } from 'bun:test'
import { paletteSpoken } from './paletteSpoken.ts'

const empty = 'No matches. Try a thread title or a project name.'

test('a query speaks its result count, singular and plural', () => {
  expect(paletteSpoken({ query: 'fix', results: 1, loadingArchived: false, emptyText: empty })).toBe('1 result.')
  expect(paletteSpoken({ query: 'fix', results: 12, loadingArchived: false, emptyText: empty })).toBe('12 results.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(paletteSpoken({ query: 'zzz', results: 0, loadingArchived: false, emptyText: empty })).toBe(empty)
  expect(paletteSpoken({ query: '', results: 0, loadingArchived: false, emptyText: 'No archived threads.' })).toBe('No archived threads.')
})

test('loading archived threads speaks before any count', () => {
  expect(paletteSpoken({ query: '', results: 0, loadingArchived: true, emptyText: empty })).toBe('Loading archived threads.')
})

test('browsing with results and no query stays silent', () => {
  expect(paletteSpoken({ query: '', results: 40, loadingArchived: false, emptyText: empty })).toBe('')
  expect(paletteSpoken({ query: '  ', results: 40, loadingArchived: false, emptyText: empty })).toBe('')
})
