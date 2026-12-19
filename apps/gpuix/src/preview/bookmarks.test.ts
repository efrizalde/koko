import { expect, test } from 'bun:test'
import { bookmarkForAddress, mergeBookmarks, parseBookmarks, visibleBookmarks, type PreviewBookmark } from './bookmarksModel.ts'

const row = (id: string, at: number, extra: Partial<PreviewBookmark> = {}): PreviewBookmark =>
  ({ id, title: id, address: `http://localhost:5173/${id}`, at, ...extra })

test('bookmarks parse, drop damaged rows, and find by address', () => {
  const list = parseBookmarks(JSON.stringify([row('a', 1), { id: 'x' }, 'junk', row('b', 2)]))
  expect(list.map(r => r.id)).toEqual(['b', 'a'])
  expect(bookmarkForAddress(list, 'http://localhost:5173/a')?.id).toBe('a')
  expect(parseBookmarks('broken')).toEqual([])
})

test('concurrent edits merge without losing writes, and a removal stays removed', () => {
  const merged = mergeBookmarks([row('a', 3), row('b', 1)], [row('c', 2), row('b', 4, { deleted: true })])
  expect(visibleBookmarks(merged).map(r => r.id)).toEqual(['a', 'c'])
  expect(mergeBookmarks(merged, [row('b', 1)])).toEqual(merged)
})
