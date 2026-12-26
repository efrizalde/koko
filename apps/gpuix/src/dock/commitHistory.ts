// Pure geometry and labels for the commit history graph (#216). Lanes are
// laid out by the daemon over the unfiltered history, so these helpers
// only draw what a row already knows: lanes merging in from above, lanes
// passing through, and lanes leaving toward the parents.
import type { GitLogEntry } from '../../../../packages/koko-client/src/types.ts'

/** Commits per history page; the dock appends pages as the reader scrolls. */
export const HISTORY_PAGE = 100
/** Fixed row height, so the virtual list can window a long history. */
export const HISTORY_ROW_HEIGHT = 44
const LANE_WIDTH = 14
/** Past this many lanes a dock-width graph misleads more than it helps. */
export const MAX_GRAPH_LANES = 12

/**
 * Width of the graph column for these rows, or 0 for the flat-list
 * fallback when the history branches wider than the dock can draw
 * honestly. One width for every row keeps subjects aligned.
 */
export function graphWidth(commits: readonly GitLogEntry[]): number {
  const widest = commits.reduce((max, commit) => Math.max(max, commit.lane_count ?? 1), 1)
  return widest > MAX_GRAPH_LANES ? 0 : widest * LANE_WIDTH
}

const laneX = (lane: number) => lane * LANE_WIDTH + LANE_WIDTH / 2

/**
 * The row's graph as one monochrome SVG (tinted by the caller): through
 * lanes run the full height, incoming lanes curve into the node,
 * outgoing lanes curve away toward the parents, and HEAD's node is
 * filled while every other node is a ring.
 */
export function graphSvg(commit: GitLogEntry, width: number, height = HISTORY_ROW_HEIGHT): string {
  const lane = commit.lane ?? 0
  const x = laneX(lane)
  const mid = height / 2
  const paths: string[] = []
  for (const through of commit.through ?? []) {
    paths.push(`M${laneX(through)} 0V${height}`)
  }
  for (const incoming of commit.incoming ?? []) {
    paths.push(incoming === lane ? `M${x} 0V${mid}` : `M${laneX(incoming)} 0C${laneX(incoming)} ${mid} ${x} ${mid / 2} ${x} ${mid}`)
  }
  for (const outgoing of commit.outgoing ?? []) {
    paths.push(outgoing === lane ? `M${x} ${mid}V${height}` : `M${x} ${mid}C${x} ${mid + mid / 2} ${laneX(outgoing)} ${mid} ${laneX(outgoing)} ${height}`)
  }
  const node = commit.is_head
    ? `<circle cx="${x}" cy="${mid}" r="4" fill="#000"/>`
    : `<circle cx="${x}" cy="${mid}" r="3.2" fill="none" stroke="#000" stroke-width="1.6"/>`
  const lines = paths.length ? `<path d="${paths.join('')}" fill="none" stroke="#000" stroke-width="1.4"/>` : ''
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${lines}${node}</svg>`
}

/** Short date for the row's quiet meta line; the full message is in the detail. */
export function commitDate(date: string, now = new Date()): string {
  const at = new Date(date)
  if (Number.isNaN(at.getTime())) return ''
  const sameYear = at.getFullYear() === now.getFullYear()
  return at.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' })
}

/** One quiet line under the subject: who, when, and the short hash. */
export function commitMeta(commit: GitLogEntry, now = new Date()): string {
  return [commit.author, commitDate(commit.date, now), commit.hash.slice(0, 7)].filter(Boolean).join(' · ')
}

/**
 * The selected commit's detail line: parents and labels the row itself
 * truncates away. Empty when there is nothing the row did not already say.
 */
export function commitDetail(commit: GitLogEntry): string {
  const parents = (commit.parents ?? []).map((parent) => parent.slice(0, 7))
  const parts = [
    parents.length ? `${parents.length === 1 ? 'Parent' : 'Parents'} ${parents.join(' ')}` : 'Root commit',
    ...(commit.refs ?? []),
  ]
  return parts.join(' · ')
}

/**
 * What a screen reader hears as history search narrows the graph (#37).
 * Browsing stays silent. A pending or loading query says it is searching
 * instead of leaving the previous count in the live region, and a settled
 * query names only the commits loaded so far when more pages remain.
 * Failures stay silent here because the visible problem announces itself.
 */
export function historySearchSpoken(input: {
  query: string
  debounced: string
  searching: boolean
  failed: boolean
  count: number
  hasMore: boolean
  emptyText: string
}): string {
  const query = input.query.trim()
  if (!query || input.failed) return ''
  if (query !== input.debounced || input.searching) return 'Searching commits.'
  if (input.count === 0) return input.emptyText
  if (input.hasMore) return `Showing ${input.count} ${input.count === 1 ? 'commit' : 'commits'} matching “${query}”. More available.`
  return `${input.count} ${input.count === 1 ? 'commit matches' : 'commits match'} “${query}”.`
}

/** Body lines of the full message, without repeating the subject row. */
export function commitBody(commit: GitLogEntry): string {
  const message = (commit.message ?? '').trim()
  if (!message || message === commit.subject.trim()) return ''
  return message.startsWith(commit.subject.trim()) ? message.slice(commit.subject.trim().length).trim() : message
}
