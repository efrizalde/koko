// Local preview bookmarks (#462): kept only in this desktop's preferences, never synced.
// A removal stays as a tombstone so a concurrent edit in another window cannot bring it back.
import { graphemePrefixWithinUnits } from '../../../../packages/koko-client/src/text.ts'

export interface PreviewBookmark {
  id: string
  title: string
  address: string
  at: number
  deleted?: boolean
}

export const BOOKMARKS_CAP = 100
const clean = (value: unknown, max: number) => typeof value === 'string' ? graphemePrefixWithinUnits(value.replace(/\s+/g, ' ').trim(), max) : ''

export function parseBookmarks(json: string | null | undefined): PreviewBookmark[] {
  let raw: unknown
  try { raw = JSON.parse(json ?? 'null') } catch { return [] }
  if (!Array.isArray(raw)) return []
  const out: PreviewBookmark[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    const id = clean(row.id, 128), title = clean(row.title, 200), address = clean(row.address, 2048)
    if (!id || !address || typeof row.at !== 'number' || !Number.isFinite(row.at)) continue
    out.push({ id, title: title || address, address, at: row.at, ...(row.deleted === true ? { deleted: true } : {}) })
  }
  return mergeBookmarks([], out)
}

/** Union by id, newest write wins. Concurrent edits keep both sides' bookmarks. */
export function mergeBookmarks(a: readonly PreviewBookmark[], b: readonly PreviewBookmark[]): PreviewBookmark[] {
  const byId = new Map<string, PreviewBookmark>()
  for (const row of [...a, ...b]) {
    const held = byId.get(row.id)
    if (!held || row.at >= held.at) byId.set(row.id, row)
  }
  return [...byId.values()].sort((x, y) => y.at - x.at).slice(0, BOOKMARKS_CAP)
}

export const visibleBookmarks = (list: readonly PreviewBookmark[]) => list.filter(row => !row.deleted)
export const bookmarkForAddress = (list: readonly PreviewBookmark[], address: string) =>
  visibleBookmarks(list).find(row => row.address === address)

/** Where focus lands when a bookmark is removed: the next row, else the previous, else null (the address field). */
export function bookmarkFocusAfterRemove(list: readonly PreviewBookmark[], removedId: string): string | null {
  const visible = visibleBookmarks(list)
  const at = visible.findIndex(row => row.id === removedId)
  if (at < 0) return null
  return visible[at + 1]?.id ?? visible[at - 1]?.id ?? null
}

