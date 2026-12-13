import { expect, test } from 'bun:test'
import { defaultOrder, sectionOrder } from './detailLayout.ts'

test('a saved layout keeps custom order and appends newly introduced sections exactly once', () => {
  const ids = sectionOrder(['notes', 'removed', 'notes', 'workspace', 'editor'])
  expect(ids.slice(0, 3)).toEqual(['notes', 'workspace', 'editor'])
  expect(ids.slice(3)).toContain('sideChats')
  expect(ids.sort()).toEqual([...defaultOrder].sort())
})
