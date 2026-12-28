// What a screen reader hears from the Timeline tab filter
// (`Timeline.tsx`). The All / Comments / Reviews / Commits segmented
// control swaps the entries under it, its option counts are not part of
// the options' accessible names, and the empty line is plain text, so
// neither reaches a reader on its own. Browsing All stays silent, since
// the entries themselves are the announcement then. Loading and a failed
// first load stay silent here too: the loading rows carry a status role
// and the problem state carries an alert, so each speaks once through
// its own surface. The count is entries on screen, consecutive commits
// collapsed into one push included, since that is what the filter
// narrows. Older entries beyond the loaded pages, or past the kept
// limit, may still match, so an incomplete list says more may be
// available instead of claiming a total.
import type { TimelineFilter } from './model.ts'

const NOUN: Record<Exclude<TimelineFilter, 'all'>, [string, string]> = {
  comments: ['comment', 'comments'],
  reviews: ['review', 'reviews'],
  commits: ['commit entry', 'commit entries'],
}

export function timelineSpoken(state: {
  filter: TimelineFilter
  loaded: boolean
  failed: boolean
  entries: number
  more: boolean
  emptyText: string
}): string {
  if (state.filter === 'all' || !state.loaded || state.failed) return ''
  if (!state.entries) return state.emptyText
  const noun = NOUN[state.filter][state.entries === 1 ? 0 : 1]
  const count = `${state.entries} ${noun}.`
  return state.more ? `${count} More may be available.` : count
}
