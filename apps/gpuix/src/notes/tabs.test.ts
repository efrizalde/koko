import { expect, test } from 'bun:test'
import {
  EMPTY_NOTES_TABS,
  NOTES_GALLERY_TAB,
  closeAllNoteTabs,
  closeNoteTab,
  closeNoteTabsToRight,
  closeOtherNoteTabs,
  cycleNoteTabs,
  numberNoteTab,
  openNoteTab,
  pruneNoteTabs,
  readNotesTabs,
  reopenNoteTabAt,
  replaceNoteTab,
  selectNoteTab,
} from './tabs.ts'

test('openNoteTab appends new notes and focuses existing ones without duplicates', () => {
  const s1 = openNoteTab(EMPTY_NOTES_TABS, 'a')
  expect(s1).toEqual({ tabs: ['a'], active: 'a' })
  const s2 = openNoteTab(s1, 'b')
  expect(s2).toEqual({ tabs: ['a', 'b'], active: 'b' })
  const s3 = openNoteTab(s2, 'a')
  expect(s3).toEqual({ tabs: ['a', 'b'], active: 'a' })
  expect(openNoteTab(s3, 'a')).toBe(s3)
  expect(openNoteTab(s3, '')).toBe(s3)
})

test('selectNoteTab switches between gallery and open tabs only', () => {
  const state = { tabs: ['a', 'b'], active: 'a' }
  expect(selectNoteTab(state, null)).toEqual({ tabs: ['a', 'b'], active: null })
  expect(selectNoteTab(state, NOTES_GALLERY_TAB)).toEqual({ tabs: ['a', 'b'], active: null })
  expect(selectNoteTab(state, 'b')).toEqual({ tabs: ['a', 'b'], active: 'b' })
  expect(selectNoteTab(state, 'missing')).toBe(state)
  expect(selectNoteTab(state, 'a')).toBe(state)
})

test('closeNoteTab activates right neighbor, then left neighbor, then gallery', () => {
  const state = { tabs: ['a', 'b', 'c'], active: 'b' }
  expect(closeNoteTab(state, 'b')).toEqual({ tabs: ['a', 'c'], active: 'c' })
  expect(closeNoteTab({ tabs: ['a', 'c'], active: 'c' }, 'c')).toEqual({ tabs: ['a'], active: 'a' })
  expect(closeNoteTab({ tabs: ['a'], active: 'a' }, 'a')).toEqual({ tabs: [], active: null })
  expect(closeNoteTab(state, 'a')).toEqual({ tabs: ['b', 'c'], active: 'b' })
  expect(closeNoteTab(state, 'missing')).toBe(state)
})

test('closeOtherNoteTabs, closeNoteTabsToRight, and closeAllNoteTabs', () => {
  const state = { tabs: ['a', 'b', 'c', 'd'], active: 'd' }
  expect(closeOtherNoteTabs(state, 'b')).toEqual({ tabs: ['b'], active: 'b' })
  expect(closeOtherNoteTabs(state, null)).toEqual(EMPTY_NOTES_TABS)
  expect(closeOtherNoteTabs(state, NOTES_GALLERY_TAB)).toEqual(EMPTY_NOTES_TABS)
  expect(closeOtherNoteTabs(state, 'missing')).toBe(state)

  expect(closeNoteTabsToRight(state, 'b')).toEqual({ tabs: ['a', 'b'], active: 'b' })
  expect(closeNoteTabsToRight({ tabs: ['a', 'b', 'c'], active: 'a' }, 'b')).toEqual({ tabs: ['a', 'b'], active: 'a' })
  expect(closeNoteTabsToRight(state, 'd')).toBe(state)
  expect(closeNoteTabsToRight(state, 'missing')).toBe(state)

  expect(closeAllNoteTabs()).toEqual(EMPTY_NOTES_TABS)
})

test('replaceNoteTab swaps in place and deduplicates', () => {
  expect(replaceNoteTab({ tabs: ['a', 'b', 'c'], active: 'b' }, 'b', 'x')).toEqual({ tabs: ['a', 'x', 'c'], active: 'x' })
  expect(replaceNoteTab({ tabs: ['a', 'b', 'c'], active: 'a' }, 'b', 'c')).toEqual({ tabs: ['a', 'c'], active: 'a' })
  expect(replaceNoteTab({ tabs: ['a', 'b'], active: 'b' }, 'b', 'a')).toEqual({ tabs: ['a'], active: 'a' })
  const unchanged = { tabs: ['a'], active: 'a' }
  expect(replaceNoteTab(unchanged, 'missing', 'x')).toBe(unchanged)
  expect(replaceNoteTab(unchanged, 'a', 'a')).toBe(unchanged)
})

test('pruneNoteTabs keeps valid tabs and chooses neighbor when active is removed', () => {
  const state = { tabs: ['a', 'b', 'c', 'd'], active: 'b' }
  expect(pruneNoteTabs(state, new Set(['a', 'c', 'd']))).toEqual({ tabs: ['a', 'c', 'd'], active: 'c' })
  expect(pruneNoteTabs({ tabs: ['a', 'b'], active: 'b' }, new Set(['a']))).toEqual({ tabs: ['a'], active: 'a' })
  expect(pruneNoteTabs({ tabs: ['a', 'b'], active: 'a' }, new Set())).toEqual(EMPTY_NOTES_TABS)
  const keep = { tabs: ['a', 'b'], active: 'a' }
  expect(pruneNoteTabs(keep, new Set(['a', 'b']))).toBe(keep)
  expect(pruneNoteTabs(state, new Set(['a', 'b', 'c', 'd']))).toBe(state)
  expect(pruneNoteTabs({ tabs: ['a', 'b'], active: null }, new Set(['a']))).toEqual({ tabs: ['a'], active: null })
})

test('cycleNoteTabs wraps across gallery and open tabs', () => {
  expect(cycleNoteTabs(EMPTY_NOTES_TABS, 1)).toBe(EMPTY_NOTES_TABS)
  const s = { tabs: ['a', 'b'], active: null as string | null }
  expect(cycleNoteTabs(s, 1)).toEqual({ tabs: ['a', 'b'], active: 'a' })
  expect(cycleNoteTabs({ tabs: ['a', 'b'], active: 'a' }, 1)).toEqual({ tabs: ['a', 'b'], active: 'b' })
  expect(cycleNoteTabs({ tabs: ['a', 'b'], active: 'b' }, 1)).toEqual({ tabs: ['a', 'b'], active: null })
  expect(cycleNoteTabs(s, -1)).toEqual({ tabs: ['a', 'b'], active: 'b' })
  expect(cycleNoteTabs({ tabs: ['a', 'b'], active: 'a' }, -1)).toEqual({ tabs: ['a', 'b'], active: null })
})

test('numberNoteTab maps 1 to gallery, 2-8 to tabs, 9 to last tab', () => {
  const state = { tabs: ['a', 'b', 'c'], active: 'a' }
  expect(numberNoteTab(state, 1)).toEqual({ tabs: ['a', 'b', 'c'], active: null })
  expect(numberNoteTab(state, 2)).toBe(state)
  expect(numberNoteTab(state, 3)).toEqual({ tabs: ['a', 'b', 'c'], active: 'b' })
  expect(numberNoteTab(state, 4)).toEqual({ tabs: ['a', 'b', 'c'], active: 'c' })
  expect(numberNoteTab(state, 5)).toBe(state)
  expect(numberNoteTab(state, 9)).toEqual({ tabs: ['a', 'b', 'c'], active: 'c' })
  expect(numberNoteTab(EMPTY_NOTES_TABS, 9)).toBe(EMPTY_NOTES_TABS)
})

test('reopenNoteTabAt clamps index and focuses existing tab', () => {
  expect(reopenNoteTabAt({ tabs: ['a', 'c'], active: 'a' }, 'b', 1)).toEqual({ tabs: ['a', 'b', 'c'], active: 'b' })
  expect(reopenNoteTabAt({ tabs: ['a', 'b'], active: 'a' }, 'c', 99)).toEqual({ tabs: ['a', 'b', 'c'], active: 'c' })
  expect(reopenNoteTabAt({ tabs: ['a', 'b'], active: 'a' }, 'c', -5)).toEqual({ tabs: ['c', 'a', 'b'], active: 'c' })
  expect(reopenNoteTabAt({ tabs: ['a', 'b'], active: 'a' }, 'b', 0)).toEqual({ tabs: ['a', 'b'], active: 'b' })
})

test('readNotesTabs validates persisted state and migrates legacy lastOpenId', () => {
  expect(readNotesTabs({ tabs: ['a', 'a', '', 123, 'b'], active: 'b' }, 'legacy')).toEqual({ tabs: ['a', 'b'], active: 'b' })
  expect(readNotesTabs({ tabs: ['a'], active: 'missing' }, 'legacy')).toEqual({ tabs: ['a'], active: null })
  expect(readNotesTabs({ tabs: [], active: null }, 'legacy')).toEqual(EMPTY_NOTES_TABS)
  expect(readNotesTabs(null, 'legacy')).toEqual({ tabs: ['legacy'], active: 'legacy' })
  expect(readNotesTabs('bad', 'legacy')).toEqual({ tabs: ['legacy'], active: 'legacy' })
  expect(readNotesTabs(null, null)).toEqual(EMPTY_NOTES_TABS)
  expect(readNotesTabs(null, '')).toEqual(EMPTY_NOTES_TABS)
})
