// The archive search's pure logic (`Archived.tsx` draws it): the filters a
// reader composes, the `threads.search` call they make, and why a hit matched.
import { foldSearchText, prepareSearchQuery, searchTextMatch } from '../../../../packages/koko-client/src/searchText.ts'
import type { ThreadSearchHit, ThreadsSearchParams } from '../../../../packages/koko-client/src/types.ts'

export type ArchiveDateRange = 'any' | 'week' | 'month' | 'quarter'
export const ARCHIVE_DATE_RANGES: readonly { value: ArchiveDateRange; label: string }[] = [
  { value: 'any', label: 'Any time' },
  { value: 'week', label: '7 days' },
  { value: 'month', label: '30 days' },
  { value: 'quarter', label: '90 days' },
]

export interface ArchiveFilters {
  query: string
  /** Search every project instead of only the one whose archive opened. */
  allProjects: boolean
  dateRange: ArchiveDateRange
  hasChanges: boolean
}

export const EMPTY_ARCHIVE_FILTERS: ArchiveFilters = { query: '', allProjects: false, dateRange: 'any', hasChanges: false }

const RANGE_DAYS: Record<Exclude<ArchiveDateRange, 'any'>, number> = { week: 7, month: 30, quarter: 90 }

/** The `updated_after` bound a date range means at `now`; null for any time. */
export function updatedAfterFor(range: ArchiveDateRange, now: Date): string | null {
  if (range === 'any') return null
  return new Date(now.getTime() - RANGE_DAYS[range] * 24 * 60 * 60 * 1000).toISOString()
}

/** The daemon search one filter state makes. Archived threads only, always. */
export function archiveSearchParams(filters: ArchiveFilters, projectId: string, now: Date, cursor?: string | null): ThreadsSearchParams {
  return {
    project_id: projectId,
    all_projects: filters.allProjects,
    query: filters.query.trim() || null,
    include_archived: true,
    archived_only: true,
    updated_after: updatedAfterFor(filters.dateRange, now),
    has_changes: filters.hasChanges,
    cursor: cursor ?? null,
    limit: 50,
  }
}

/** Why a hit is in the results: its title matched, or a message did (the snippet says which). */
export function matchReason(hit: ThreadSearchHit, query: string): 'title' | 'message' | null {
  if (!query.trim()) return null
  // Same matching as retrieval: the phrase, or every word, in the title.
  if (searchTextMatch(hit.thread.title, query)) return 'title'
  // Widest tier: some words matched somewhere. The snippet is only the
  // reason when it holds a query term (or identifier part); a fallback
  // latest-message snippet must not pose as the match. Punctuation-only
  // queries have no terms, so the phrase itself is the needle.
  const prepared = prepareSearchQuery(query)
  const needles = [...new Set([...prepared.terms, ...prepared.parts])]
  if (!needles.length && prepared.folded) needles.push(prepared.folded)
  const holds = (text: string) => {
    const folded = foldSearchText(text)
    return needles.some((needle) => folded.includes(needle))
  }
  if (hit.snippet && holds(hit.snippet)) return 'message'
  return holds(hit.thread.title) ? 'title' : null
}

/** Whether any filter narrows the plain archive list (the empty state says which kind of empty it is). */
export const filtersActive = (filters: ArchiveFilters): boolean =>
  filters.query.trim() !== '' || filters.allProjects || filters.dateRange !== 'any' || filters.hasChanges

/** One archived-list row: a hit, plus the finished children archived with it that folded in (#457). */
export interface ArchivedRow {
  hit: ThreadSearchHit
  /** Titles of children archived with this thread, in hit order. */
  childTitles: string[]
}

/**
 * Fold children archived with a parent into the parent's row (#457). A child
 * whose parent is not in these hits (a search matched only the child's title)
 * keeps its own row, so the title stays findable; a child archived on its own
 * (no `archived_with`) is left to the caller's filter. The caller counts
 * results from the unfolded hits, so counts include children.
 */
export function foldArchivedHits(hits: readonly ThreadSearchHit[]): ArchivedRow[] {
  const rows = new Map<string, ArchivedRow>()
  const order: ArchivedRow[] = []
  for (const hit of hits) {
    if (hit.thread.archived_with) continue
    rows.set(hit.thread.id, { hit, childTitles: [] })
  }
  // Rows keep hit order: an orphan child keeps the place its match earned
  // instead of sinking below every non-child hit.
  for (const hit of hits) {
    const parent = hit.thread.archived_with ? rows.get(hit.thread.archived_with) : undefined
    if (parent) parent.childTitles.push(hit.thread.title || 'Untitled')
    else order.push(hit.thread.archived_with ? { hit, childTitles: [] } : rows.get(hit.thread.id)!)
  }
  return order
}

/**
 * The hits left after restoring `threadId`: the thread itself and the
 * children archived with it come back together (#457), so both leave the
 * archived list. A child archived on its own has no `archived_with` marker
 * for this thread and stays.
 */
export function withoutRestoredHits(hits: readonly ThreadSearchHit[], threadId: string): ThreadSearchHit[] {
  return hits.filter((hit) => hit.thread.id !== threadId && hit.thread.archived_with !== threadId)
}

/**
 * How many of an archive batch the sidebar's Archived count carries (#457):
 * the thread itself when the daemon counts it (a top-level thread, or a
 * child that went with its parent), plus the finished children that went
 * with it. A child archived on its own is not counted, but its own finished
 * children are. The same number comes off the count when the batch is
 * restored, so archiving and restoring move the count by the same amount.
 */
export function archivedBatchCount(
  thread: { parent_thread_id?: string | null; subagent?: unknown; delegation?: unknown; archived_with?: string | null },
  cascadedChildren: number,
): number {
  const counted = (!thread.parent_thread_id && !thread.subagent && !thread.delegation) || !!thread.archived_with
  return (counted ? 1 : 0) + cascadedChildren
}
