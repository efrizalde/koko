import { describe, expect, test } from 'bun:test'
import { pluginsSpoken } from './pluginsSpoken.ts'

const empty = 'No plugins match. Try another filter or refresh after installing a plugin in your agent.'
const state = { query: 'git', filter: 'all' as const, count: 0, shown: 0, expanded: false, emptyText: empty }

describe('pluginsSpoken', () => {
  test('browsing the full list stays silent', () => {
    expect(pluginsSpoken({ ...state, query: '', count: 4, shown: 4 })).toBe('')
    expect(pluginsSpoken({ ...state, query: '  ', count: 0 })).toBe('')
  })

  test('a query or a filter speaks the count', () => {
    expect(pluginsSpoken({ ...state, count: 1, shown: 1 })).toBe('1 plugin.')
    expect(pluginsSpoken({ ...state, count: 3, shown: 3 })).toBe('3 plugins.')
    expect(pluginsSpoken({ ...state, query: '', filter: 'missing', count: 2, shown: 2 })).toBe('2 plugins.')
    expect(pluginsSpoken({ ...state, query: '', filter: 'different', count: 1, shown: 1 })).toBe('1 plugin.')
  })

  test('Show more while browsing speaks the shown count past the first page', () => {
    expect(pluginsSpoken({ ...state, query: '', count: 120, shown: 50 })).toBe('')
    expect(pluginsSpoken({ ...state, query: '', count: 120, shown: 100, expanded: true })).toBe('120 plugins. Showing 100.')
    expect(pluginsSpoken({ ...state, query: '', count: 120, shown: 120, expanded: true })).toBe('120 plugins.')
  })

  test('Show more speaks how many are showing until all of them are', () => {
    expect(pluginsSpoken({ ...state, count: 120, shown: 50 })).toBe('120 plugins. Showing 50.')
    expect(pluginsSpoken({ ...state, count: 120, shown: 100 })).toBe('120 plugins. Showing 100.')
    expect(pluginsSpoken({ ...state, count: 120, shown: 120 })).toBe('120 plugins.')
  })

  test('no results speaks the visible empty line word for word', () => {
    expect(pluginsSpoken({ ...state, query: 'zzz' })).toBe(empty)
    expect(pluginsSpoken({ ...state, query: '', filter: 'missing' })).toBe(empty)
  })
})
