import { describe, expect, test } from 'bun:test'
import { saveNoteSpoken } from './saveNoteSpoken.ts'

describe('saveNoteSpoken', () => {
  test('browsing and whitespace queries stay silent', () => {
    expect(saveNoteSpoken({ query: '', matches: 12, showing: 12 })).toBe('')
    expect(saveNoteSpoken({ query: '   ', matches: 12, showing: 12 })).toBe('')
  })

  test('a query speaks its match count, singular and plural, naming the trimmed query', () => {
    expect(saveNoteSpoken({ query: 'rent', matches: 1, showing: 1 })).toBe('1 note matches “rent”.')
    expect(saveNoteSpoken({ query: ' rent ', matches: 3, showing: 3 })).toBe('3 notes match “rent”.')
  })

  test('matches past the shown page say how many are showing', () => {
    expect(saveNoteSpoken({ query: 'a', matches: 80, showing: 50 })).toBe('Showing 50 of 80 notes matching “a”.')
  })

  test('no matches names the New note row that stays on screen', () => {
    expect(saveNoteSpoken({ query: 'zzz', matches: 0, showing: 0 })).toBe('No notes match “zzz”. New note is available.')
  })
})
