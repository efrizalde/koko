// Archive search filters compose into one daemon call; hits say why they matched.
import { expect, test } from 'bun:test'
import type { ThreadSearchHit } from '../../../../packages/koko-client/src/types.ts'
import { EMPTY_ARCHIVE_FILTERS, archiveSearchParams, archivedBatchCount, filtersActive, foldArchivedHits, matchReason, updatedAfterFor, withoutRestoredHits } from './archiveSearch.ts'

const now = new Date('2026-12-08T12:00:00Z')

test('date ranges bound the search from now', () => {
  expect(updatedAfterFor('any', now)).toBeNull()
  expect(updatedAfterFor('week', now)).toBe('2026-12-01T12:00:00.000Z')
  expect(updatedAfterFor('quarter', now)).toBe('2026-09-09T12:00:00.000Z')
})

test('filters compose into archived-only search params', () => {
  const params = archiveSearchParams({ query: '  needle ', allProjects: true, dateRange: 'month', hasChanges: true }, 'p1', now, 'cur')
  expect(params).toEqual({
    project_id: 'p1',
    all_projects: true,
    query: 'needle',
    include_archived: true,
    archived_only: true,
    updated_after: '2026-11-08T12:00:00.000Z',
    has_changes: true,
    cursor: 'cur',
    limit: 50,
  })
  expect(archiveSearchParams(EMPTY_ARCHIVE_FILTERS, 'p1', now).query).toBeNull()
})

test('a hit says whether its title or a message matched', () => {
  const hit = (title: string, snippet?: string) => ({ thread: { title }, snippet }) as unknown as ThreadSearchHit
  expect(matchReason(hit('Fix the Needle bug'), 'needle')).toBe('title')
  expect(matchReason(hit('Something else', '…a needle in the log…'), 'needle')).toBe('message')
  expect(matchReason(hit('Something else'), 'needle')).toBeNull()
  expect(matchReason(hit('Needle'), '')).toBeNull()
  expect(matchReason(hit('beta notes on alpha', 'alpha in a message'), 'alpha beta')).toBe('title')
  expect(matchReason(hit('beta only', 'alpha in a message'), 'alpha beta')).toBe('message')
  expect(matchReason(hit('Café notes', 'x'), 'cafe')).toBe('title')
  // Widest tier: one title word matched, the snippet is an unrelated
  // latest message. The row reads as a title match, not a message one.
  expect(matchReason(hit('Installer size audit', 'latest message about lunch'), 'installer windows')).toBe('title')
  expect(matchReason(hit('Something else', 'latest message about lunch'), 'installer windows')).toBeNull()
})

test('the empty state knows whether filters narrowed anything', () => {
  expect(filtersActive(EMPTY_ARCHIVE_FILTERS)).toBe(false)
  expect(filtersActive({ ...EMPTY_ARCHIVE_FILTERS, hasChanges: true })).toBe(true)
  expect(filtersActive({ ...EMPTY_ARCHIVE_FILTERS, query: '  ' })).toBe(false)
})

test('children archived with a parent fold into its row; a child-title match keeps its row', () => {
  const hit = (id: string, title: string, archived_with?: string) =>
    ({ thread: { id, title, ...(archived_with ? { archived_with } : {}) } }) as unknown as ThreadSearchHit
  const folded = foldArchivedHits([hit('p', 'Parent'), hit('c1', 'Child one', 'p'), hit('c2', 'Child two', 'p'), hit('q', 'Other')])
  expect(folded.map((row) => [row.hit.thread.id, row.childTitles])).toEqual([
    ['p', ['Child one', 'Child two']],
    ['q', []],
  ])
  const orphan = foldArchivedHits([hit('c1', 'Child one', 'p')])
  expect(orphan.map((row) => row.hit.thread.id)).toEqual(['c1'])
  // Rows keep hit order: the orphan child stays where its match ranked it,
  // and a child listed before its parent still folds into the parent row.
  const ranked = foldArchivedHits([hit('c1', 'Child one', 'missing'), hit('q', 'Other'), hit('c2', 'Child two', 'p'), hit('p', 'Parent')])
  expect(ranked.map((row) => [row.hit.thread.id, row.childTitles])).toEqual([
    ['c1', []],
    ['q', []],
    ['p', ['Child two']],
  ])
})

test('restoring a parent drops its cascaded children from the hits, separately archived threads stay', () => {
  const hit = (id: string, archived_with?: string) =>
    ({ thread: { id, title: id, ...(archived_with ? { archived_with } : {}) } }) as unknown as ThreadSearchHit
  const hits = [hit('p'), hit('c1', 'p'), hit('c2', 'p'), hit('separate'), hit('other-child', 'q')]
  expect(withoutRestoredHits(hits, 'p').map((h) => h.thread.id)).toEqual(['separate', 'other-child'])
  // Restoring a cascaded child on its own drops only that child.
  expect(withoutRestoredHits(hits, 'c1').map((h) => h.thread.id)).toEqual(['p', 'c2', 'separate', 'other-child'])
})

test('the archived count carries a batch whole, on archive and on restore', () => {
  // A top-level thread and the finished children that went with it.
  expect(archivedBatchCount({}, 2)).toBe(3)
  expect(archivedBatchCount({}, 0)).toBe(1)
  // A child archived on its own is not counted; its finished children are.
  expect(archivedBatchCount({ parent_thread_id: 'p', delegation: {} }, 2)).toBe(2)
  expect(archivedBatchCount({ parent_thread_id: 'p', delegation: {} }, 0)).toBe(0)
  // A child that went with its parent is counted, so restoring it alone
  // takes one off the count.
  expect(archivedBatchCount({ parent_thread_id: 'p', delegation: {}, archived_with: 'p' }, 0)).toBe(1)
})
