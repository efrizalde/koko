import { expect, test } from 'bun:test'
import { sessionsSpoken } from './sessionsSpoken.ts'

const base = { query: '', filtered: false, loading: false, results: 12, page: 0, hasMore: false, errors: 0, emptyText: 'No saved sessions here.' }

test('a query or filter speaks its session count, singular and plural', () => {
  expect(sessionsSpoken({ ...base, query: 'fix', results: 1 })).toBe('1 session.')
  expect(sessionsSpoken({ ...base, filtered: true })).toBe('12 sessions.')
  expect(sessionsSpoken({ ...base, query: 'fix', hasMore: true })).toBe('12 sessions in this batch.')
})

test('paging speaks the page with its count', () => {
  expect(sessionsSpoken({ ...base, page: 1 })).toBe('Page 2. 12 sessions.')
})

test('no results speaks the visible empty line word for word', () => {
  expect(sessionsSpoken({ ...base, query: 'zzz', results: 0, emptyText: 'No sessions match “zzz”. Try another title, folder, or session ID.' }))
    .toBe('No sessions match “zzz”. Try another title, folder, or session ID.')
})

test('searching speaks while a query loads, browsing stays silent', () => {
  expect(sessionsSpoken({ ...base, query: 'fix', loading: true })).toBe('Searching sessions.')
  expect(sessionsSpoken({ ...base, loading: true })).toBe('')
  expect(sessionsSpoken(base)).toBe('')
})

test('agent errors speak beside the count and on their own', () => {
  expect(sessionsSpoken({ ...base, query: 'fix', errors: 2 })).toBe('12 sessions. 2 agents could not be listed.')
  expect(sessionsSpoken({ ...base, errors: 1 })).toBe('1 agent could not be listed.')
})
