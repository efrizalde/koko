// The agents-you-can-add search speaks its count; browsing stays silent.
import { describe, expect, test } from 'bun:test'
import { agentsSpoken } from './agentsSpoken.ts'

const emptyText = 'No agents match “zzz”'

describe('agentsSpoken', () => {
  test('browsing with no query stays silent, whitespace included', () => {
    expect(agentsSpoken({ query: '', count: 12, emptyText, ready: true })).toBe('')
    expect(agentsSpoken({ query: '   ', count: 12, emptyText, ready: true })).toBe('')
  })

  test('a query speaks its count, singular and plural', () => {
    expect(agentsSpoken({ query: 'gemini', count: 1, emptyText, ready: true })).toBe('1 result.')
    expect(agentsSpoken({ query: 'cli', count: 12, emptyText, ready: true })).toBe('12 results.')
  })

  test('no results speaks the visible empty line word for word', () => {
    expect(agentsSpoken({ query: 'zzz', count: 0, emptyText, ready: true })).toBe(emptyText)
  })

  test('loading and failed loads stay silent here; their own rows announce', () => {
    expect(agentsSpoken({ query: 'gemini', count: 0, emptyText, ready: false })).toBe('')
    expect(agentsSpoken({ query: 'gemini', count: 3, emptyText, ready: false })).toBe('')
  })
})
