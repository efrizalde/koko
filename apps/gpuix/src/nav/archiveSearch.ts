// The archive search's pure logic (`Archived.tsx` draws it): the filters a
// reader composes, the `threads.search` call they make, and why a hit matched.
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
  const q = query.trim().toLowerCase()
  if (!q) return null
  if (hit.thread.title.toLowerCase().includes(q)) return 'title'
  return hit.snippet ? 'message' : null
}

/** Whether any filter narrows the plain archive list (the empty state says which kind of empty it is). */
export const filtersActive = (filters: ArchiveFilters): boolean =>
  filters.query.trim() !== '' || filters.allProjects || filters.dateRange !== 'any' || filters.hasChanges
