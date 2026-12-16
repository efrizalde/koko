import { expect, test } from 'bun:test'
import type { Issue, Project, PullRequest } from '../../../../packages/koko-client/src/types.ts'
import { appendLinkedIssues, matchingLinkedItems, restoreLinkedView, sortLinkedPulls } from './linkedItemsModel.ts'

const group = { id: 'g', kind: 'group', members: [
  { name: 'Server', path: 'api', status: 'ok' }, { name: 'Client', path: 'ui', status: 'ok' },
  { name: 'Old', path: 'old', status: 'missing' },
] } as Project
const issue: Issue = { number: 7, repo: 'api', title: 'Login hangs', url: '', state: 'OPEN', author: 'ada', created_at: '', updated_at: '', labels: [{ name: 'bug', color: '000000' }] }
const pull: PullRequest = { number: 71, repo: 'ui', title: 'Repair session', url: '', state: 'OPEN', author: 'lee', updated_at: '', head: 'fix/auth', base: 'main', is_draft: false }

test('group issue pages keep the same number in different repositories without repeating an overlapping result', () => {
  const other = { ...issue, repo: 'ui' }
  const items = appendLinkedIssues([issue], [other, issue])
  expect(items).toEqual([issue, other])
  expect(matchingLinkedItems(group, items, 'client')).toEqual([other])
})

test('search distinguishes exact issue references from longer numbers and includes branches and issue labels', () => {
  const items = [issue, pull]
  expect(matchingLinkedItems(group, items, ' #7 ')).toEqual([issue])
  expect(matchingLinkedItems(group, items, '!71')).toEqual([pull])
  expect(matchingLinkedItems(group, items, 'Auth')).toEqual([pull])
  expect(matchingLinkedItems(group, items, 'BUG')).toEqual([issue])
})

test('restoring a detail never redirects a removed group member to another repository with the same issue number', () => {
  const saved = { kind: 'issues', state: 'closed', detail: { repo: 'ui', number: 7 } } as const
  expect(restoreLinkedView(group, saved)).toEqual({ ...saved, sort: 'updated' })
  for (const repo of ['old', 'removed', undefined]) {
    expect(restoreLinkedView(group, { ...saved, detail: { repo, number: 7 } })).toEqual({ ...saved, detail: null, sort: 'updated' })
  }
  expect(restoreLinkedView(group, { ...saved, detail: { repo: 'ui', number: -1 } }).detail).toBeNull()
})

// A thread linked to pull requests in mixed states, with #12 stacked on #11 (its base is #11's head).
const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest => ({
  number, title: `Pull ${number}`, url: '', state: 'OPEN', author: 'ada', updated_at: '',
  head: `feat/${number}`, base: 'main', is_draft: false, ...over,
})
const mixed = [
  pr(10, { review_decision: 'REVIEW_REQUIRED', merge_state_status: 'BLOCKED' }), // awaiting review
  pr(11, { review_decision: 'APPROVED', merge_state_status: 'CLEAN' }), // approved, stack base
  pr(13, { is_draft: true, merge_state_status: 'DRAFT' }), // draft
  pr(12, { base: 'feat/11', checks_summary: { total: 3, passed: 1, failed: 2, pending: 0, skipped: 0 } }), // needs attention, stacked on #11
  pr(14, { state: 'MERGED' }),
  pr(9, { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }), // needs attention
]
const numbers = (items: PullRequest[]) => items.map(p => p.number)

test('each sort order reorders the linked pull requests as named, default keeping today\u2019s order', () => {
  expect(numbers(sortLinkedPulls(mixed, 'updated'))).toEqual([10, 11, 12, 13, 14, 9])
  // Readiness as on the pull requests page: needs attention, awaiting review, approved, drafts, merged last.
  // The stack takes its most urgent member's place (#12), so #11 rides with it ahead of awaiting review.
  expect(numbers(sortLinkedPulls(mixed, 'readiness'))).toEqual([11, 12, 9, 10, 13, 14])
  // Blocked on me: fix first, then merge what is ready, then what waits on others.
  expect(numbers(sortLinkedPulls(mixed, 'blocked'))).toEqual([11, 12, 9, 10, 13, 14])
  expect(numbers(sortLinkedPulls(mixed, 'number'))).toEqual([9, 10, 11, 12, 13, 14])
})

test('blocked on me puts an approved pull request ahead of one awaiting review, readiness does not', () => {
  const items = [pr(20, { review_decision: 'REVIEW_REQUIRED', merge_state_status: 'BLOCKED' }), pr(21, { review_decision: 'APPROVED', merge_state_status: 'CLEAN' })]
  expect(numbers(sortLinkedPulls(items, 'readiness'))).toEqual([20, 21])
  expect(numbers(sortLinkedPulls(items, 'blocked'))).toEqual([21, 20])
})

test('a stack stays together in stack order under every sort, even scattered in today\u2019s order', () => {
  const scattered = [pr(31, { base: 'feat/30' }), pr(40, { is_draft: true }), pr(30), pr(32, { base: 'feat/31' })]
  for (const sort of ['updated', 'readiness', 'blocked', 'number'] as const) {
    const out = numbers(sortLinkedPulls(scattered, sort))
    expect(out.filter(n => n !== 40)).toEqual([30, 31, 32])
    expect(Math.max(...[30, 31, 32].map(n => out.indexOf(n))) - Math.min(...[30, 31, 32].map(n => out.indexOf(n)))).toBe(2)
  }
  // The same head branch name in another repository is not a stack.
  const crossRepo = [pr(50, { repo: 'api', head: 'feat/x' }), pr(51, { repo: 'ui', base: 'feat/x' }), pr(52, { repo: 'api', is_draft: true })]
  expect(numbers(sortLinkedPulls(crossRepo, 'readiness'))).toEqual([50, 51, 52])
})

test('the chosen sort is remembered, and a saved value that is not a sort falls back to the default', () => {
  expect(restoreLinkedView(group, { kind: 'pulls', state: 'open', detail: null, sort: 'blocked' }).sort).toBe('blocked')
  expect(restoreLinkedView(group, { kind: 'pulls', state: 'open', detail: null }).sort).toBe('updated')
  expect(restoreLinkedView(group, { kind: 'pulls', state: 'open', detail: null, sort: 'bogus' as never }).sort).toBe('updated')
})
