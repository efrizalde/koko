import { describe, expect, test } from 'bun:test'
import { notesPaneSpoken } from './notesPaneSpoken.ts'

describe('notesPaneSpoken', () => {
  test('loading and a failed empty load stay silent beside their own sources', () => {
    expect(notesPaneSpoken(false, false, 'Koko', [])).toBe('')
    expect(notesPaneSpoken(false, false, 'Koko', [{ label: 'Recent', count: 2, shown: 2 }])).toBe('')
    expect(notesPaneSpoken(true, true, 'Koko', [{ label: 'Pinned', count: 0, shown: 0 }])).toBe('')
  })

  test('empty names the scope, singular and plural counts speak by section', () => {
    expect(notesPaneSpoken(true, false, 'Global', [])).toBe('No other notes for Global.')
    expect(notesPaneSpoken(true, false, 'Koko', [{ label: 'Recent', count: 1, shown: 1 }])).toBe('1 other note for Koko. Recent 1.')
    expect(notesPaneSpoken(true, false, 'Koko', [
      { label: 'Pinned', count: 2, shown: 2 },
      { label: 'Decisions', count: 3, shown: 3 },
      { label: 'Recent', count: 0, shown: 0 },
    ])).toBe('5 other notes for Koko. Pinned 2, Decisions 3.')
  })

  test('capped rows name how many are showing, standing rows still speak beside a failure', () => {
    expect(notesPaneSpoken(true, false, 'Koko', [
      { label: 'Pinned', count: 10, shown: 8 },
      { label: 'Recent', count: 52, shown: 42 },
    ])).toBe('62 other notes for Koko. Showing 50 of 62. Pinned 10, Recent 52.')
    expect(notesPaneSpoken(true, true, 'Koko', [{ label: 'Recent', count: 2, shown: 2 }])).toBe('2 other notes for Koko. Recent 2.')
  })
})
