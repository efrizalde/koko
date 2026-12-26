import { expect, test } from 'bun:test'
import { settingsSpoken } from './settingsSpoken.ts'

const emptyText = 'No settings match “zzzz”.'

test('a query speaks its result count, singular and plural', () => {
  expect(settingsSpoken({ query: 'theme', results: 1, emptyText })).toBe('1 result.')
  expect(settingsSpoken({ query: 'theme', results: 12, emptyText })).toBe('12 results.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(settingsSpoken({ query: 'zzzz', results: 0, emptyText })).toBe(emptyText)
})

test('browsing with no query stays silent', () => {
  expect(settingsSpoken({ query: '', results: 0, emptyText })).toBe('')
  expect(settingsSpoken({ query: '  ', results: 12, emptyText })).toBe('')
})
