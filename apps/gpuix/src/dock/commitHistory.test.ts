// History graph drawing: lane geometry, the flat fallback past the
// drawable width, and labels that never repeat the subject row.
import { expect, test } from 'bun:test'
import { commitBody, commitDetail, commitMeta, graphSvg, graphWidth, historySpoken, MAX_GRAPH_LANES } from './commitHistory.ts'
import type { GitLogEntry } from '../../../../packages/koko-client/src/types.ts'

const commit = (over: Partial<GitLogEntry>): GitLogEntry => ({
  hash: 'abcdef1234567890',
  author: 'Ada',
  date: '2026-12-17T10:00:00+00:00',
  subject: 'work',
  ...over,
})

test('graph width follows the widest row and falls back flat when too wide', () => {
  expect(graphWidth([commit({ lane_count: 1 })])).toBe(14)
  expect(graphWidth([commit({ lane_count: 3 }), commit({ lane_count: 2 })])).toBe(42)
  expect(graphWidth([commit({ lane_count: MAX_GRAPH_LANES + 1 })])).toBe(0)
  expect(graphWidth([])).toBe(14)
})

test('a merge row draws through, incoming, and outgoing lanes', () => {
  const svg = graphSvg(commit({ lane: 0, incoming: [0], through: [2], outgoing: [0, 1], lane_count: 3 }), 42)
  expect(svg).toContain('M35 0V44') // through lane 2
  expect(svg).toContain('M7 0V22') // own lane from above
  expect(svg).toContain('M7 22V44') // first parent below
  expect(svg).toContain('C7 33 21 22 21 44') // second parent curves to lane 1
})

test('convergence curves into the node and HEAD is the filled node', () => {
  const root = graphSvg(commit({ lane: 0, incoming: [0, 1], outgoing: [] }), 28)
  expect(root).toContain('M21 0C21 22 7 11 7 22')
  expect(root).toContain('fill="none"')
  const head = graphSvg(commit({ is_head: true }), 14)
  expect(head).toContain('r="4" fill="#000"')
})

test('meta and detail say only what the subject row does not', () => {
  const entry = commit({ parents: ['1234567890abcdef', 'fedcba0987654321'], refs: ['main', 'tag: v1'] })
  expect(commitMeta(entry, new Date('2026-12-17T12:00:00Z'))).toContain('Ada')
  expect(commitMeta(entry)).toContain('abcdef1')
  expect(commitDetail(entry)).toBe('Parents 1234567 fedcba0 · main · tag: v1')
  expect(commitDetail(commit({ parents: [] }))).toBe('Root commit')
})

test('the body never repeats the subject', () => {
  expect(commitBody(commit({ message: 'work' }))).toBe('')
  expect(commitBody(commit({ message: 'work\n\nwhy it matters' }))).toBe('why it matters')
  expect(commitBody(commit({}))).toBe('')
})

test('history search speaks searching, count, more, and the empty line', () => {
  const base = { query: '', debounced: '', allBranches: false, count: 100, hasMore: true, pending: false, failed: false, emptyText: 'No commits match “zzz”.' }
  // Browsing the current branch stays silent, whitespace included, and
  // clearing a search back to browsing goes silent at once.
  expect(historySpoken(base)).toBe('')
  expect(historySpoken({ ...base, query: '   ' })).toBe('')
  expect(historySpoken({ ...base, debounced: 'fix', pending: true })).toBe('')
  // Searching is marked at the keystroke, before the debounce lands.
  expect(historySpoken({ ...base, query: 'fix' })).toBe('Searching history.')
  // The debounce handoff: the debounced query has landed but the fresh
  // walk has not, so the previous count must not speak under it. The
  // same pending state covers a scope switch.
  expect(historySpoken({ ...base, query: 'fix', debounced: 'fix', pending: true })).toBe('Searching history.')
  expect(historySpoken({ ...base, allBranches: true, pending: true })).toBe('Searching history.')
  // Paging keeps the count; the grown count speaks when the page lands.
  expect(historySpoken({ ...base, query: 'fix', debounced: 'fix' })).toBe('Showing 100 commits matching “fix”. More available.')
  expect(historySpoken({ ...base, query: ' fix ', debounced: 'fix', count: 1, hasMore: false })).toBe('1 commit matches “fix”.')
  expect(historySpoken({ ...base, query: 'fix', debounced: 'fix', count: 3, hasMore: false })).toBe('3 commits match “fix”.')
  // The All scope is a filter too, even with no query.
  expect(historySpoken({ ...base, allBranches: true })).toBe('Showing 100 commits. More available.')
  expect(historySpoken({ ...base, allBranches: true, count: 3, hasMore: false })).toBe('3 commits.')
  // No matches speaks the visible empty line word for word.
  expect(historySpoken({ ...base, query: 'zzz', debounced: 'zzz', count: 0, hasMore: false })).toBe(base.emptyText)
  // A failed load leaves the alert line to speak.
  expect(historySpoken({ ...base, query: 'fix', debounced: 'fix', failed: true })).toBe('')
})
