import { describe, expect, test } from 'bun:test'
import { skillsSpoken } from './skillsSpoken.ts'

const empty = 'No skills match “zzz”.'

describe('skillsSpoken', () => {
  test('browsing the whole list stays silent', () => {
    expect(skillsSpoken({ query: '', filter: 'all', count: 12, shown: 12, emptyText: empty })).toBe('')
    expect(skillsSpoken({ query: '  ', filter: 'all', count: 0, shown: 0, emptyText: empty })).toBe('')
  })

  test('a query speaks its count, singular and plural', () => {
    expect(skillsSpoken({ query: 'pdf', filter: 'all', count: 1, shown: 1, emptyText: empty })).toBe('1 skill.')
    expect(skillsSpoken({ query: 'pdf', filter: 'all', count: 3, shown: 3, emptyText: empty })).toBe('3 skills.')
  })

  test('a filter speaks its count without a query', () => {
    expect(skillsSpoken({ query: '', filter: 'missing', count: 2, shown: 2, emptyText: empty })).toBe('2 skills.')
  })

  test('a paged narrowed list says how many are showing', () => {
    expect(skillsSpoken({ query: 'a', filter: 'all', count: 120, shown: 60, emptyText: empty })).toBe('120 skills. Showing 60.')
    expect(skillsSpoken({ query: 'a', filter: 'all', count: 120, shown: 120, emptyText: empty })).toBe('120 skills.')
  })

  test('no results speaks the visible empty line word for word', () => {
    expect(skillsSpoken({ query: 'zzz', filter: 'all', count: 0, shown: 0, emptyText: empty })).toBe(empty)
    expect(skillsSpoken({ query: '', filter: 'different', count: 0, shown: 0, emptyText: 'Every machine has the same version of each skill.' })).toBe('Every machine has the same version of each skill.')
  })
})
