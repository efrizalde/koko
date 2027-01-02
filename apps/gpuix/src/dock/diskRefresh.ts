// Following the checkout on disk (#591): the Explorer tree and a file tab must show the checked-out
// commit's files after any move (branch switch, detached-HEAD tag hop, same-branch reset or pull),
// not the previous commit's. The trigger is what is on disk, compared by identity: a directory
// listing and a file's version change exactly when the checkout changes them, whatever the branch
// name did, and they also cover agent edits and non-Git folders. Polling `git.status` instead would
// run its slow-lane subprocesses (porcelain over untracked files, the pull-request lookup) on a
// timer; a listing is one directory read and a file check is a version compare. These helpers are
// the pure comparisons the polls in `Explorer.tsx` use, so an unchanged checkout re-renders nothing
// and loses no cursor, focus or scroll state.
import type { FileEntry } from '../../../../packages/koko-client/src/types.ts'

/** How often the tree and an open file re-check the disk; the file editor's long-standing cadence. */
export const DISK_POLL_MS = 2000
/** Directories re-listed per tick, root first: a tree expanded everywhere stays bounded. */
export const DISK_POLL_MAX_DIRS = 32
/** Search re-runs every this many ticks: it rebuilds the daemon's file index, unlike a listing. */
export const DISK_POLL_SEARCH_TICKS = 5

/** Whether two listings of one directory are the same rows, so the tree can keep its state. */
export function sameEntries(a: readonly FileEntry[], b: readonly FileEntry[]): boolean {
  return a.length === b.length && a.every((entry, index) => {
    const other = b[index]!
    return entry.name === other.name && entry.path === other.path && entry.kind === other.kind && entry.size === other.size
  })
}

/** Whether two search result lists are the same paths in the same order. */
export function samePaths(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path, index) => path === b[index])
}

export type ListingState = FileEntry[] | 'loading' | 'error' | undefined

/**
 * The directories worth re-listing: the root, then each expanded directory still reachable from a
 * listing (or pinned into the tree). A directory the checkout deleted drops out once its parent's
 * fresh listing no longer names it, so the poll never retries a gone folder forever; a directory
 * the checkout added appears collapsed in its parent and needs no listing until opened.
 */
export function refreshDirs(listings: Record<string, ListingState>, expanded: ReadonlySet<string>, pinned: ReadonlySet<string> = new Set()): string[] {
  const out = ['']
  const seen = new Set(out)
  const scan = (from: number) => {
    for (let index = from; index < out.length && out.length < DISK_POLL_MAX_DIRS; index++) {
      const listing = listings[out[index]!]
      if (!Array.isArray(listing)) continue
      for (const entry of listing) {
        if (entry.kind !== 'directory' || !expanded.has(entry.path) || seen.has(entry.path)) continue
        seen.add(entry.path)
        out.push(entry.path)
        if (out.length >= DISK_POLL_MAX_DIRS) break
      }
    }
  }
  scan(0)
  const pinnedStart = out.length
  for (const path of pinned) {
    if (out.length >= DISK_POLL_MAX_DIRS) break
    if (expanded.has(path) && !seen.has(path)) { seen.add(path); out.push(path) }
  }
  // A pinned folder's expanded children are reachable from its listing too.
  scan(pinnedStart)
  return out
}
