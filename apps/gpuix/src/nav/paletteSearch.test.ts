// Palette search ranking: title matches before project-name-only matches,
// exact accents before folded ones, newest first inside a tier, and a
// query reaching past the browsing slice.
import { expect, test } from 'bun:test'
import { prepareSearchQuery } from '../../../../packages/koko-client/src/searchText.ts'
import { PALETTE_THREAD_BROWSE_LIMIT, rankPaletteMatches, visiblePaletteThreads } from './paletteSearch.ts'

// Thread rows as Palette.tsx builds them: label is the title, keywords
// carry title and project name. Input order is newest first.
const thread = (id: string, title: string, project: string) => ({
  id,
  label: title,
  keywords: `${title} ${project}`,
  group: 'Threads',
})

const ids = (items: { id: string }[]) => items.map((item) => item.id)

test('a title match lists before a newer project-name-only match', () => {
  const ranked = rankPaletteMatches(
    [thread('project-only', 'Fix the build', 'Apollo'), thread('title', 'Apollo landing notes', 'Zeus')],
    prepareSearchQuery('apollo'),
  )
  expect(ids(ranked)).toEqual(['title', 'project-only'])
})

test('project-name-only matches still list, newest first', () => {
  const ranked = rankPaletteMatches(
    [
      thread('newer', 'Fix the build', 'Apollo'),
      thread('title', 'Apollo landing notes', 'Zeus'),
      thread('older', 'Write the docs', 'Apollo'),
      thread('miss', 'Unrelated', 'Zeus'),
    ],
    prepareSearchQuery('apollo'),
  )
  expect(ids(ranked)).toEqual(['title', 'newer', 'older'])
})

test('a title match outside the browsing slice still appears when searched', () => {
  const threads = Array.from({ length: PALETTE_THREAD_BROWSE_LIMIT + 5 }, (_, i) =>
    thread(`t${i}`, i === PALETTE_THREAD_BROWSE_LIMIT + 4 ? 'Apollo landing notes' : `Thread ${i}`, 'Zeus'),
  )
  expect(visiblePaletteThreads(threads, false)).toHaveLength(PALETTE_THREAD_BROWSE_LIMIT)
  const ranked = rankPaletteMatches(visiblePaletteThreads(threads, true), prepareSearchQuery('apollo'))
  expect(ids(ranked)).toEqual([`t${PALETTE_THREAD_BROWSE_LIMIT + 4}`])
})

test('exact accents rank above folded-only matches, title tier inside each', () => {
  const ranked = rankPaletteMatches(
    [
      thread('folded-title', 'Café menu', 'Zeus'),
      thread('exact-project', 'Fix the build', 'Cafe'),
      thread('exact-title', 'Cafe menu', 'Zeus'),
      thread('folded-project', 'Write the docs', 'Café'),
    ],
    prepareSearchQuery('cafe'),
  )
  expect(ids(ranked)).toEqual(['exact-title', 'exact-project', 'folded-title', 'folded-project'])
})

test('other groups keep one tier for label and keyword matches', () => {
  const ranked = rankPaletteMatches(
    [
      { id: 'keyword', label: 'New thread', keywords: 'new thread create', group: 'Suggested' },
      { id: 'label', label: 'Create note', keywords: 'create note', group: 'Suggested' },
    ],
    prepareSearchQuery('create'),
  )
  expect(ids(ranked)).toEqual(['keyword', 'label'])
  expect(ranked[1]?.ranges).toEqual([{ start: 0, end: 6 }])
})

test('a folded title with an exact project name ranks below an exact title', () => {
  const ranked = rankPaletteMatches(
    [
      thread('folded-title-exact-project', 'Café menu', 'Cafe'),
      thread('exact-title', 'Cafe menu', 'Zeus'),
      thread('folded-title', 'Café notes', 'Zeus'),
    ],
    prepareSearchQuery('cafe'),
  )
  expect(ids(ranked)).toEqual(['exact-title', 'folded-title-exact-project', 'folded-title'])
})
