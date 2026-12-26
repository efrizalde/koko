import { describe, expect, test } from 'bun:test'
import { integrationsSpoken } from './integrationsSpoken.ts'

const empty = 'No matches. Nothing matches “zzz”. Try a different search.'

describe('integrationsSpoken', () => {
  test('browsing with no query stays silent', () => {
    expect(integrationsSpoken({ query: '', noun: 'plugin', loading: false, count: 12, shown: 12, emptyText: empty })).toBe('')
    expect(integrationsSpoken({ query: '  ', noun: 'connector', loading: true, count: 0, shown: 0, emptyText: empty })).toBe('')
  })

  test('a query speaks its count, singular and plural', () => {
    expect(integrationsSpoken({ query: 'pdf', noun: 'plugin', loading: false, count: 1, shown: 1, emptyText: empty })).toBe('1 plugin.')
    expect(integrationsSpoken({ query: 'pdf', noun: 'connector', loading: false, count: 3, shown: 3, emptyText: empty })).toBe('3 connectors.')
  })

  test('a paged result says how many are showing', () => {
    expect(integrationsSpoken({ query: 'a', noun: 'plugin', loading: false, count: 120, shown: 40, emptyText: empty })).toBe('120 plugins. Showing 40.')
    expect(integrationsSpoken({ query: 'a', noun: 'plugin', loading: false, count: 120, shown: 120, emptyText: empty })).toBe('120 plugins.')
  })

  test('loading under a query speaks searching, not a stale count', () => {
    expect(integrationsSpoken({ query: 'pdf', noun: 'connector', loading: true, count: 0, shown: 0, emptyText: empty })).toBe('Searching connectors.')
  })

  test('no results speaks the visible empty line word for word', () => {
    expect(integrationsSpoken({ query: 'zzz', noun: 'plugin', loading: false, count: 0, shown: 0, emptyText: empty })).toBe(empty)
  })

  test('a failed load with no rows stays silent, stale rows keep their count', () => {
    expect(integrationsSpoken({ query: 'zzz', noun: 'plugin', loading: false, failed: true, count: 0, shown: 0, emptyText: empty })).toBe('')
    expect(integrationsSpoken({ query: 'pdf', noun: 'plugin', loading: false, failed: true, count: 3, shown: 3, emptyText: empty })).toBe('3 plugins.')
  })
})
