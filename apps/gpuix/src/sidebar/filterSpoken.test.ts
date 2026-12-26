import { expect, test } from 'bun:test'
import { sidebarFilterSpoken } from './filterSpoken.ts'

test('sidebar filter speaks only while filtering', () => {
  expect(sidebarFilterSpoken(false, '', 12, 'No pinned threads.')).toBe('')
  expect(sidebarFilterSpoken(true, 'Pinned', 1, 'No pinned threads.')).toBe('Pinned: 1 thread showing.')
  expect(sidebarFilterSpoken(true, 'Working Codex · urgent', 3, 'No threads.')).toBe('Working Codex · urgent: 3 threads showing.')
  expect(sidebarFilterSpoken(true, 'Pinned', 0, 'No pinned threads.')).toBe('No pinned threads.')
  expect(sidebarFilterSpoken(true, 'Pinned', 0, '')).toBe('Pinned: no threads showing.')
})
