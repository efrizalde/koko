import { describe, expect, test } from 'bun:test'
import type { FileEntry } from '../../../../packages/koko-client/src/types.ts'
import { DISK_POLL_MAX_DIRS, refreshDirs, sameEntries, samePaths } from './diskRefresh.ts'

const dir = (path: string): FileEntry => ({ name: path.split('/').pop()!, path, kind: 'directory', size: null })
const file = (path: string, size = 1): FileEntry => ({ name: path.split('/').pop()!, path, kind: 'file', size })

describe('following the checkout on disk (#591)', () => {
  test('a tag hop or same-branch reset changes the listing identity; no move keeps it', () => {
    const v2 = [dir('src'), file('app.ts', 20), file('only-v2.ts')]
    const v1 = [dir('src'), file('app.ts', 12), file('only-v1.ts')]
    expect(sameEntries(v2, v1)).toBe(false)
    expect(sameEntries(v2, [...v2])).toBe(true)
    // Same names, different size: the checkout rewrote the file.
    expect(sameEntries([file('app.ts', 20)], [file('app.ts', 12)])).toBe(false)
    // A file replaced by a directory of the same name is a change too.
    expect(sameEntries([file('thing')], [dir('thing')])).toBe(false)
    expect(samePaths(['a.ts', 'b.ts'], ['a.ts'])).toBe(false)
    expect(samePaths(['a.ts'], ['a.ts'])).toBe(true)
  })

  test('re-listing covers the root and reachable expanded directories only', () => {
    const listings = {
      '': [dir('src'), dir('docs'), file('app.ts')],
      src: [dir('src/deep'), file('src/app.ts')],
      'src/deep': [file('src/deep/x.ts')],
      docs: [file('docs/readme.md')],
      gone: [file('gone/old.ts')],
    }
    // docs is collapsed and gone is no longer named by any listing (the checkout deleted it):
    // neither is polled, so a deleted folder is never retried forever.
    expect(refreshDirs(listings, new Set(['src', 'src/deep', 'gone']))).toEqual(['', 'src', 'src/deep'])
    // A pinned expanded folder is reachable even when its parent listing omits it,
    // and so are the expanded folders inside it.
    const pinnedListings = { ...listings, '.config': [dir('.config/sub')], '.config/sub': [file('.config/sub/x.ts')] }
    expect(refreshDirs(pinnedListings, new Set(['.config', '.config/sub']), new Set(['.config']))).toEqual(['', '.config', '.config/sub'])
    // Nothing expanded: just the root, where a checkout's added and removed files first show.
    expect(refreshDirs(listings, new Set())).toEqual([''])
  })

  test('the poll stays bounded however much of the tree is expanded', () => {
    const names = Array.from({ length: DISK_POLL_MAX_DIRS + 20 }, (_, i) => `d${i}`)
    const listings = { '': names.map(dir) }
    const dirs = refreshDirs(listings, new Set(names))
    expect(dirs.length).toBe(DISK_POLL_MAX_DIRS)
    expect(dirs[0]).toBe('')
  })
})
