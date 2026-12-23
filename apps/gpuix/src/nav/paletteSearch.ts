// Palette search ranking: exact-accent matches above folded-only ones, as
// before, and inside each of those tiers a thread matched by its title
// above a thread matched only by its project name. Input order holds
// inside every tier, so threads stay newest first within a tier and the
// other groups keep their usual order. Browsing without a query shows
// only the most recent threads; a query filters the full active list.
import {
  matchSearchText,
  prepareSearchText,
  type PreparedSearchQuery,
  type SearchMatchRange,
} from '../../../../packages/koko-client/src/searchText.ts'

/** How many active threads the palette lists before a query is typed. */
export const PALETTE_THREAD_BROWSE_LIMIT = 40

/** The threads to build rows for: the recent slice to browse, all of them to search. */
export function visiblePaletteThreads<T>(threads: readonly T[], searching: boolean): T[] {
  return searching ? [...threads] : threads.slice(0, PALETTE_THREAD_BROWSE_LIMIT)
}

export interface PaletteSearchItem {
  label: string
  keywords: string
  group: string
}

/**
 * Filter `items` to matches for `query`, ranked exact before folded and,
 * for thread rows, title matches before project-name-only matches. A
 * thread row's label is its title and its keywords carry the project
 * name, so a keyword-only thread match is a project-name match. Other
 * groups match on label or keywords in one tier, as before.
 */
export function rankPaletteMatches<T extends PaletteSearchItem>(
  items: readonly T[],
  query: PreparedSearchQuery,
): (T & { ranges?: SearchMatchRange[] })[] {
  const exactLabel: (T & { ranges?: SearchMatchRange[] })[] = []
  const exactProjectOnly: (T & { ranges?: SearchMatchRange[] })[] = []
  const foldedLabel: (T & { ranges?: SearchMatchRange[] })[] = []
  const foldedProjectOnly: (T & { ranges?: SearchMatchRange[] })[] = []
  for (const item of items) {
    const labelMatch = matchSearchText(prepareSearchText(item.label), query)
    const keywordMatch = labelMatch?.exact ? null : matchSearchText(prepareSearchText(item.keywords), query)
    if (!labelMatch && !keywordMatch) continue
    const projectOnly = item.group === 'Threads' && !labelMatch
    const exact = !!(labelMatch?.exact || keywordMatch?.exact)
    const ranked = { ...item, ranges: labelMatch?.ranges }
    if (exact) (projectOnly ? exactProjectOnly : exactLabel).push(ranked)
    else (projectOnly ? foldedProjectOnly : foldedLabel).push(ranked)
  }
  return [...exactLabel, ...exactProjectOnly, ...foldedLabel, ...foldedProjectOnly]
}
