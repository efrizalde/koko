import { describe, expect, test } from 'bun:test'
import { changesSpoken } from './changesSpoken.ts'

const emptyText = 'No files match this filter.'
const speak = (over: Partial<Parameters<typeof changesSpoken>[0]> = {}) =>
  changesSpoken({ query: 'src', matches: 3, loaded: true, done: true, emptyText, ...over })

describe('changes spoken results', () => {
  test('browsing, whitespace, and first load stay silent', () => {
    expect(speak({ query: '' })).toBe('')
    expect(speak({ query: '   ' })).toBe('')
    expect(speak({ loaded: false })).toBe('')
  })

  test('a settled filter speaks its count, singular and plural, query trimmed', () => {
    expect(speak()).toBe('3 files match “src”.')
    expect(speak({ matches: 1 })).toBe('1 file matches “src”.')
    expect(speak({ query: '  src  ' })).toBe('3 files match “src”.')
  })

  test('while more pages can arrive the count is loaded only, never a total', () => {
    expect(speak({ done: false })).toBe('3 files match “src”. More may be available.')
    expect(speak({ matches: 0, done: false })).toBe('No loaded files match “src”. More may be available.')
  })

  test('no matches once every page is in speaks the visible empty line word for word', () => {
    expect(speak({ matches: 0 })).toBe(emptyText)
  })
})
