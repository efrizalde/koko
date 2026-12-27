import { describe, expect, test } from 'bun:test'
import { pickSpoken } from './pickSpoken.ts'

const base = { folder: false, query: 'pick', count: 3, searching: false, failed: false, ready: true, emptyText: 'No match' }

describe('pickSpoken', () => {
  test('browsing, whitespace, not ready, and failed stay silent', () => {
    expect(pickSpoken({ ...base, query: '' })).toBe('')
    expect(pickSpoken({ ...base, query: '   ' })).toBe('')
    expect(pickSpoken({ ...base, ready: false })).toBe('')
    expect(pickSpoken({ ...base, failed: true, count: 0 })).toBe('')
  })

  test('searching stands in for the previous count', () => {
    expect(pickSpoken({ ...base, searching: true })).toBe('Searching files.')
    expect(pickSpoken({ ...base, searching: true, count: 0 })).toBe('Searching files.')
    expect(pickSpoken({ ...base, folder: true, searching: true })).toBe('Searching folders.')
  })

  test('file counts name the trimmed query, cap named honestly', () => {
    expect(pickSpoken({ ...base, query: ' pick ', count: 1 })).toBe('1 file matches “pick”.')
    expect(pickSpoken(base)).toBe('3 files match “pick”.')
    expect(pickSpoken({ ...base, count: 60 })).toBe('Showing 60 files matching “pick”. More may be available.')
    expect(pickSpoken({ ...base, count: 0 })).toBe('No match')
  })

  test('folder counts name the rows showing', () => {
    expect(pickSpoken({ ...base, folder: true, count: 1 })).toBe('1 folder showing.')
    expect(pickSpoken({ ...base, folder: true, count: 4 })).toBe('4 folders showing.')
    expect(pickSpoken({ ...base, folder: true, count: 0 })).toBe('No match')
    expect(pickSpoken({ ...base, count: 0, emptyText: 'This chat has no project folder.' })).toBe('This chat has no project folder.')
  })
})
