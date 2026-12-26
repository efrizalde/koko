import { describe, expect, test } from 'bun:test'
import { branchSpoken } from './branchSpoken.ts'

const emptyText = 'No branches match “zzz”'

describe('branchSpoken', () => {
  test('browsing and whitespace stay silent', () => {
    expect(branchSpoken({ query: '', matches: 40, start: 0, shown: 32, emptyText })).toBe('')
    expect(branchSpoken({ query: '  ', matches: 40, start: 32, shown: 8, emptyText })).toBe('')
  })

  test('counts singular and plural, naming the trimmed query', () => {
    expect(branchSpoken({ query: ' fix ', matches: 1, start: 0, shown: 1, emptyText })).toBe('1 branch matches “fix”.')
    expect(branchSpoken({ query: 'fix', matches: 3, start: 0, shown: 3, emptyText })).toBe('3 branches match “fix”.')
  })

  test('a page of many names the showing range', () => {
    expect(branchSpoken({ query: 'feat', matches: 70, start: 32, shown: 32, emptyText })).toBe('70 branches match “feat”. Showing 33 to 64.')
    expect(branchSpoken({ query: 'feat', matches: 70, start: 64, shown: 6, emptyText })).toBe('70 branches match “feat”. Showing 65 to 70.')
  })

  test('no matches speaks the visible empty line', () => {
    expect(branchSpoken({ query: 'zzz', matches: 0, start: 0, shown: 0, emptyText })).toBe(emptyText)
  })
})
