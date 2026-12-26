import { describe, expect, test } from 'bun:test'
import { pickSpoken } from './pickSpoken.ts'

const base = { folder: false, query: 'main', pending: false, loading: false, matches: 3, emptyText: 'No match' }

describe('pickSpoken', () => {
  test('browsing, whitespace, and the first load stay silent', () => {
    expect(pickSpoken({ ...base, query: '' })).toBe('')
    expect(pickSpoken({ ...base, query: '   ' })).toBe('')
    expect(pickSpoken({ ...base, loading: true, matches: 0 })).toBe('')
  })

  test('a pending search speaks searching instead of the previous count', () => {
    expect(pickSpoken({ ...base, pending: true })).toBe('Searching files.')
    expect(pickSpoken({ ...base, folder: true, pending: true })).toBe('Searching folders.')
  })

  test('a settled filter speaks its count, singular and plural, naming the trimmed query', () => {
    expect(pickSpoken({ ...base, query: ' main ', matches: 1 })).toBe('1 file matches “main”.')
    expect(pickSpoken(base)).toBe('3 files match “main”.')
    expect(pickSpoken({ ...base, folder: true, matches: 1 })).toBe('1 folder matches “main”.')
    expect(pickSpoken({ ...base, folder: true, matches: 2 })).toBe('2 folders match “main”.')
  })

  test('a full file page says more may be available instead of claiming a total', () => {
    expect(pickSpoken({ ...base, matches: 60 })).toBe('Showing 60 files matching “main”. More may be available.')
  })

  test('no matches speaks the visible empty line', () => {
    expect(pickSpoken({ ...base, matches: 0 })).toBe('No match')
    expect(pickSpoken({ ...base, matches: 0, emptyText: 'This chat has no project folder.' })).toBe('This chat has no project folder.')
  })
})
