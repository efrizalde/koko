// Local preview bookmarks store (#462): preferences only, merged on write.
import { useSyncExternalStore } from 'react'
import { graphemePrefixWithinUnits } from '../../../../packages/koko-client/src/text.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { load, save } from '../shell/persist.ts'
import { mergeBookmarks, parseBookmarks, visibleBookmarks, type PreviewBookmark } from './bookmarksModel.ts'
export * from './bookmarksModel.ts'

const key = () => `koko.preview.bookmarks.${activeEnvironment().id}`
let cache: { key: string; list: PreviewBookmark[] } | null = null
const listeners = new Set<() => void>()
function read(): PreviewBookmark[] {
  const k = key()
  if (!cache || cache.key !== k) cache = { key: k, list: parseBookmarks(load<string | null>(k, null)) }
  return cache.list
}
function write(list: PreviewBookmark[]) {
  // Merge with what is stored now, so an edit from another window is not lost.
  const merged = mergeBookmarks(parseBookmarks(load<string | null>(key(), null)), list)
  cache = { key: key(), list: merged }
  save(key(), JSON.stringify(merged))
  listeners.forEach(l => l())
}
export function useBookmarks(): PreviewBookmark[] {
  return useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l) } }, () => visibleBookmarks(read()))
}
export function saveBookmark(row: Omit<PreviewBookmark, 'at' | 'deleted'>, at = Date.now()) {
  const title = graphemePrefixWithinUnits(row.title.replace(/\s+/g, ' ').trim(), 200)
  write([{ ...row, title: title || row.address, address: graphemePrefixWithinUnits(row.address.trim(), 2048), at }])
}
export function removeBookmark(id: string, at = Date.now()) {
  const held = read().find(row => row.id === id)
  if (held) write([{ ...held, at, deleted: true }])
}
export const newBookmarkId = () => `bm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
