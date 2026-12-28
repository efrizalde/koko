import { expect, test } from 'bun:test'
import { bookmarkFocusAfterRemove, bookmarkForAddress, mergeBookmarks, parseBookmarks, visibleBookmarks, type PreviewBookmark } from './bookmarksModel.ts'

const row = (id: string, at: number, extra: Partial<PreviewBookmark> = {}): PreviewBookmark =>
  ({ id, title: id, address: `http://localhost:5173/${id}`, at, ...extra })

test('bookmarks parse, drop damaged rows, and find by address', () => {
  const list = parseBookmarks(JSON.stringify([row('a', 1), { id: 'x' }, 'junk', row('b', 2)]))
  expect(list.map(r => r.id)).toEqual(['b', 'a'])
  expect(bookmarkForAddress(list, 'http://localhost:5173/a')?.id).toBe('a')
  expect(parseBookmarks('broken')).toEqual([])
})

test('a capped title or address never splits a grapheme', () => {
  const title = `${'a'.repeat(199)}\u{1F600} tail`
  const address = `${'a'.repeat(2047)}\u{1F600}`
  const [parsed] = parseBookmarks(JSON.stringify([{ id: 'x', title, address, at: 1 }]))
  expect(parsed?.title).toBe('a'.repeat(199))
  expect(parsed?.address).toBe('a'.repeat(2047))
})

test('concurrent edits merge without losing writes, and a removal stays removed', () => {
  const merged = mergeBookmarks([row('a', 3), row('b', 1)], [row('c', 2), row('b', 4, { deleted: true })])
  expect(visibleBookmarks(merged).map(r => r.id)).toEqual(['a', 'c'])
  expect(mergeBookmarks(merged, [row('b', 1)])).toEqual(merged)
})

test('focus after a removal lands on the next row, then the previous, then nowhere', () => {
  const list = [row('a', 3), row('b', 2), row('c', 1)]
  expect(bookmarkFocusAfterRemove(list, 'a')).toBe('b')
  expect(bookmarkFocusAfterRemove(list, 'b')).toBe('c')
  expect(bookmarkFocusAfterRemove(list, 'c')).toBe('b')
  expect(bookmarkFocusAfterRemove([row('a', 1)], 'a')).toBeNull()
  expect(bookmarkFocusAfterRemove([row('a', 2), row('b', 1, { deleted: true })], 'a')).toBeNull()
})
