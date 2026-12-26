import { expect, test } from 'bun:test'
import { memoriesSpoken } from './memoriesSpoken.ts'

const empty = 'No memories match'

test('browsing with no query stays silent', () => {
  expect(memoriesSpoken({ query: '', searching: false, results: null, emptyText: empty })).toBe('')
  expect(memoriesSpoken({ query: '  ', searching: false, results: 4, emptyText: empty })).toBe('')
})

test('a pending search speaks before any count, never a stale one', () => {
  expect(memoriesSpoken({ query: 'rent', searching: true, results: null, emptyText: empty })).toBe('Searching memories.')
  expect(memoriesSpoken({ query: 'rent due', searching: true, results: 3, emptyText: empty })).toBe('Searching memories.')
  expect(memoriesSpoken({ query: 'rent', searching: false, results: null, emptyText: empty })).toBe('Searching memories.')
})

test('a query speaks its match count, singular and plural', () => {
  expect(memoriesSpoken({ query: 'rent', searching: false, results: 1, emptyText: empty })).toBe('1 memory matches “rent”.')
  expect(memoriesSpoken({ query: ' rent ', searching: false, results: 3, emptyText: empty })).toBe('3 memories match “rent”.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(memoriesSpoken({ query: 'zzz', searching: false, results: 0, emptyText: empty })).toBe(empty)
})
