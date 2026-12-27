import { describe, expect, test } from 'bun:test'
import { notesPaneSpoken, notesPaneSpokenKey, notesPaneSpokenSections } from './notesPaneSpoken.ts'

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

  test('a category entirely past the cap still names its count in the true total', () => {
    const sections = notesPaneSpokenSections({ count: 0, shown: 0 }, [
      { key: 'decision', label: 'Decisions', count: 5 },
      { key: 'other', label: 'Other', count: 55 },
    ], new Map([['other', 50]]))
    expect(sections).toEqual([
      { label: 'Pinned', count: 0, shown: 0 },
      { label: 'Decisions', count: 5, shown: 0 },
      { label: 'Other', count: 55, shown: 50 },
    ])
    expect(notesPaneSpoken(true, false, 'Koko', sections)).toBe('60 other notes for Koko. Showing 50 of 60. Decisions 5, Other 55.')
  })

  test('identical thread ids on different machines refill with matching scope and counts', () => {
    const sections = [
      { label: 'Pinned', count: 2, shown: 2 },
      { label: 'Decisions', count: 3, shown: 3 },
    ]
    const line = notesPaneSpoken(true, false, 'Koko', sections)
    expect(line).toBe('5 other notes for Koko. Pinned 2, Decisions 3.')
    // The pane keys the refill by machine plus thread, so the second
    // machine's identical thread id clears and refills the same line
    // instead of leaving a byte-identical label in the announcer.
    const first = notesPaneSpokenKey('machine-one\0thread', line)
    const second = notesPaneSpokenKey('machine-two\0thread', line)
    expect(second).not.toBe(first)
    expect(notesPaneSpokenKey('machine-one\0thread', line)).toBe(first)
  })

  test('uncategorized notes alone keep the Recent label, pinned counts stay whole past its cap', () => {
    const sections = notesPaneSpokenSections({ count: 10, shown: 8 }, [
      { key: 'other', label: 'Other', count: 52 },
    ], new Map([['other', 42]]))
    expect(notesPaneSpoken(true, false, 'Koko', sections)).toBe('62 other notes for Koko. Showing 50 of 62. Pinned 10, Recent 52.')
  })
})
