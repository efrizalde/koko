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
  // Tiers, best first: exact label, exact project name, folded label,
  // folded project name. Other groups fold the keyword tiers into the
  // label tiers, as before. An item takes the best tier either match
  // earns, so a folded title with an exact project name ranks with the
  // exact project matches, not with the exact titles.
  const tiers: (T & { ranges?: SearchMatchRange[] })[][] = [[], [], [], []]
  for (const item of items) {
    const labelMatch = matchSearchText(prepareSearchText(item.label), query)
    const keywordMatch = labelMatch?.exact ? null : matchSearchText(prepareSearchText(item.keywords), query)
    if (!labelMatch && !keywordMatch) continue
    const thread = item.group === 'Threads'
    const labelTier = labelMatch ? (labelMatch.exact ? 0 : 2) : Infinity
    const keywordTier = keywordMatch ? (keywordMatch.exact ? (thread ? 1 : 0) : (thread ? 3 : 2)) : Infinity
    tiers[Math.min(labelTier, keywordTier)]!.push({ ...item, ranges: labelMatch?.ranges })
  }
  return tiers.flat()
}
