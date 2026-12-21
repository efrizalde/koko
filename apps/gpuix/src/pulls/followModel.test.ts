import { expect, test } from 'bun:test'
import type { PrDetailResult } from '../../../../packages/koko-client/src/types.ts'
import { followDelayMs, followEnded, followEvents, githubRateLimitPauseMs, readAutoFollow, readFollows, signatureOf, withAutoFollow, type FollowRecord, type FollowSignature } from './followModel.ts'

const sig = (partial: Partial<FollowSignature> = {}): FollowSignature => ({
  state: 'OPEN', draft: false, head: 'abc', failing: [], review: '', comments: 2, conflict: false, mergeState: 'BLOCKED', ...partial,
})
const detail = (partial: Partial<PrDetailResult['pull_request']> = {}, checks: PrDetailResult['checks'] = []): PrDetailResult => ({
  pull_request: { number: 7, title: 'Fix it', url: 'https://github.com/acme/app/pull/7', state: 'OPEN', head: 'fix', base: 'main', is_draft: false, author: 'me', updated_at: '', ...partial },
  body: '', head_sha: 'abc', reviewers: [], checks, changed_files: 1, comment_count: 2,
})

test('the first read is a baseline and announces nothing', () => {
  expect(followEvents(null, sig({ failing: ['Tests'], review: 'APPROVED' }))).toEqual([])
})

test('check failures announce once per new failing check, never for drafts or allowed failures', () => {
  const failing = signatureOf(detail({}, [
    { name: 'Tests', status: 'COMPLETED', conclusion: 'FAILURE', url: '' },
    { name: 'Lint', status: 'COMPLETED', conclusion: 'FAILURE', url: '', allow_failure: true },
    { name: 'Build', status: 'IN_PROGRESS', conclusion: '', url: '' },
  ]))
  expect(failing.failing).toEqual(['Tests'])
  expect(followEvents(sig(), failing)).toEqual([{ kind: 'checks', text: 'Check failed: Tests' }])
  // Same failures on the next poll: silent.
  expect(followEvents(failing, failing)).toEqual([])
  // A second check joining the failures announces again, naming only the count.
  expect(followEvents(failing, sig({ failing: ['Tests', 'Types'] }))).toEqual([{ kind: 'checks', text: 'Check failed: Types' }])
  expect(followEvents(sig({ draft: true }), sig({ draft: true, failing: ['Tests'] }))).toEqual([])
})

test('verdicts, new comments, conflicts and readiness each announce once', () => {
  expect(followEvents(sig(), sig({ review: 'APPROVED' }))).toEqual([{ kind: 'verdict', text: 'Approved' }])
  expect(followEvents(sig({ review: 'APPROVED' }), sig({ review: 'APPROVED' }))).toEqual([])
  expect(followEvents(sig(), sig({ review: 'CHANGES_REQUESTED' }))).toEqual([{ kind: 'verdict', text: 'Changes requested' }])
  expect(followEvents(sig(), sig({ comments: 3 }))).toEqual([{ kind: 'comments', text: '1 new comment' }])
  expect(followEvents(sig({ comments: null }), sig({ comments: 9 }))).toEqual([])
  expect(followEvents(sig(), sig({ conflict: true, mergeState: 'DIRTY' }))).toEqual([{ kind: 'conflict', text: 'Now has conflicts' }])
  expect(followEvents(sig(), sig({ mergeState: 'CLEAN' }))).toEqual([{ kind: 'ready', text: 'Ready to merge' }])
  expect(followEvents(sig({ mergeState: 'CLEAN' }), sig({ mergeState: 'CLEAN' }))).toEqual([])
})

test('merge and close announce alone and end the follow', () => {
  expect(followEvents(sig(), sig({ state: 'MERGED', comments: 5 }))).toEqual([{ kind: 'merged', text: 'Merged' }])
  expect(followEvents(sig(), sig({ state: 'CLOSED' }))).toEqual([{ kind: 'closed', text: 'Closed' }])
  expect(followEnded(sig({ state: 'MERGED' }))).toBe(true)
  expect(followEnded(sig())).toBe(false)
})

test('persisted follows drop malformed entries and duplicates', () => {
  const good = { projectId: 'p', number: 7, title: 'Fix it', url: 'u', signature: sig() }
  expect(readFollows([good, good, { projectId: 'p', number: 0 }, { number: 3 }, 'x', null])).toEqual([good])
  expect(readFollows('nope')).toEqual([])
  expect(readFollows([{ projectId: 'p', repo: 'core', number: 8, signature: { bad: true } }]))
    .toEqual([{ projectId: 'p', repo: 'core', number: 8, title: '', url: '', signature: null }])
})

test('auto-follow is on unless turned off, and adds a baseline-free record once', () => {
  expect([undefined, true, 'yes', null].map(readAutoFollow)).toEqual([true, true, true, true])
  expect(readAutoFollow(false)).toBe(false)
  const opened: FollowRecord = { projectId: 'p', number: 9, title: 'New', url: 'u', signature: null }
  const followed = withAutoFollow([], opened)
  expect(followed).toEqual([opened])
  // Already followed: the same list, so the existing baseline is kept.
  const withBaseline = [{ ...opened, signature: sig() }]
  expect(withAutoFollow(withBaseline, opened)).toBe(withBaseline)
  // A group member is its own follow, apart from the same number elsewhere.
  expect(withAutoFollow(followed, { ...opened, repo: 'core' })).toHaveLength(2)
  // The cap drops the oldest follows first.
  const many = Array.from({ length: 50 }, (_, index) => ({ ...opened, number: index + 1 }))
  const capped = withAutoFollow(many, { ...opened, number: 99 })
  expect(capped).toHaveLength(50)
  expect(capped[0]?.number).toBe(2)
  expect(capped.at(-1)?.number).toBe(99)
})

test('polling backs off from a minute to fifteen', () => {
  expect([0, 1, 2, 3, 4, 9].map(followDelayMs)).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000])
})

test('a rate limit pauses polling until its reset, other failures do not', () => {
  const now = Date.parse('2026-12-20T23:00:00Z') - 42 * 60_000
  const daemon = (params: object) => ({ message: 'GitHub rate limit reached.', data: { problem: { kind: 'permission', subject: 'gh_rate_limit', action: { id: 'retry', label: 'Check again', params }, detail: 'HTTP 403: API rate limit exceeded' } } })
  expect(githubRateLimitPauseMs(daemon({ retry_at_ms: now + 42 * 60_000 }), now)).toBe(42 * 60_000)
  expect(githubRateLimitPauseMs(daemon({ retry_after_seconds: 300 }), now)).toBe(300_000)
  expect(githubRateLimitPauseMs(daemon({}), now)).toBe(900_000)
  // Older daemons: the wait and reset are read from the text.
  expect(githubRateLimitPauseMs(new Error('gh api x: secondary rate limit. Please wait 5 minutes.'), now)).toBe(300_000)
  expect(githubRateLimitPauseMs(new Error('gh pr list: API rate limit exceeded. Rate limit will reset at 2026-12-20T23:00:00Z.'), now)).toBe(Date.parse('2026-12-20T23:00:00Z') - now)
  expect(githubRateLimitPauseMs(new Error('gh pr list: HTTP 403: Resource not accessible'), now)).toBeNull()
  expect(githubRateLimitPauseMs(new Error('gh pr list: please run: gh auth login'), now)).toBeNull()
})
