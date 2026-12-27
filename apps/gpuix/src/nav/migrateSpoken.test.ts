import { expect, test } from 'bun:test'
import { migrateSpoken } from './migrateSpoken.ts'

const emptyText = 'No project matches.'

test('a query speaks its project count, singular and plural', () => {
  expect(migrateSpoken({ query: 'koko', results: 1, emptyText })).toBe('1 project.')
  expect(migrateSpoken({ query: 'ko', results: 12, emptyText })).toBe('12 projects.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(migrateSpoken({ query: 'zzzz', results: 0, emptyText })).toBe(emptyText)
})

test('browsing with no query stays silent', () => {
  expect(migrateSpoken({ query: '', results: 0, emptyText })).toBe('')
  expect(migrateSpoken({ query: '  ', results: 12, emptyText })).toBe('')
})
