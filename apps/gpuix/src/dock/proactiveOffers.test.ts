// Proactive panels (#262): what each live event offers, and that an offer made once is never made again.
import { expect, test } from 'bun:test'
import type { ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { KEYS_PER_THREAD, OfferRecords, THREADS_KEPT, normalizeProactiveSetting, offerFor } from './proactiveOffers.ts'

const SINCE = Date.parse('2026-12-12T10:00:00Z')
const base = { seq: 1, thread_id: 'thread-a', turn_id: 'turn-1', at: '2026-12-12T10:05:00Z' }
const event = (payload: Record<string, unknown>, at = base.at) => ({ ...base, at, ...payload }) as unknown as ThreadEvent
const checkpoint = (after: string | null, before = 'aaa') =>
  event({ kind: 'checkpoint_updated', checkpoint: { thread_id: 'thread-a', turn_id: 'turn-1', before, after, created_at: base.at } })
const pr = (number: number, owner = 'Efrizalde') =>
  event({ kind: 'pull_request_linked', link: { owner, repo: 'Koko', number, url: `https://github.com/${owner}/Koko/pull/${number}`, reason: 'pushed' } })
const task = (kind: string, id = 'task-1') => event({ kind: 'runtime_task_started', task: { id, kind } })

test('a turn that changed files offers its diff; one that changed nothing offers nothing', () => {
  expect(offerFor(checkpoint('bbb'), SINCE)).toEqual({ kind: 'diff', key: 'diff:turn-1' })
  expect(offerFor(checkpoint('aaa'), SINCE)).toBeNull()
  expect(offerFor(checkpoint(null), SINCE)).toBeNull()
})

test('a linked pull request offers its tab, keyed by the pull request, not the turn', () => {
  expect(offerFor(pr(7), SINCE)).toEqual({ kind: 'pr', key: 'pr:efrizalde/koko#7', url: 'https://github.com/Efrizalde/Koko/pull/7' })
  expect(offerFor(pr(7, 'efrizalde'), SINCE)?.key).toBe(offerFor(pr(7), SINCE)?.key)
})

test('only a subagent starting offers the Agents panel', () => {
  expect(offerFor(task('agent'), SINCE)).toEqual({ kind: 'agents', key: 'agents:task-1' })
  expect(offerFor(task('command'), SINCE)).toBeNull()
})

test('events from before the setting was turned on offer nothing', () => {
  expect(offerFor({ ...checkpoint('bbb'), at: '2026-12-12T09:59:59Z' }, SINCE)).toBeNull()
  expect(offerFor({ ...pr(7), at: 'not a time' }, SINCE)).toBeNull()
  expect(offerFor(event({ kind: 'turn_completed', stop_reason: 'completed' }), SINCE)).toBeNull()
})

test('a closed offer stays closed; a new pull request, turn or subagent offers again', () => {
  const records = new OfferRecords()
  expect(records.claim('thread-a', 'pr:efrizalde/koko#7')).toBe(true)
  // Revisiting, or the turn pushing to the same pull request again, is the same offer.
  expect(records.claim('thread-a', 'pr:efrizalde/koko#7')).toBe(false)
  expect(records.claim('thread-a', 'pr:efrizalde/koko#8')).toBe(true)
  expect(records.claim('thread-a', 'diff:turn-2')).toBe(true)
  // Another thread keeps its own record.
  expect(records.claim('thread-b', 'pr:efrizalde/koko#7')).toBe(true)
  records.forget('thread-a')
  expect(records.claim('thread-a', 'pr:efrizalde/koko#7')).toBe(true)
})

test('records survive a restart and stay bounded', () => {
  const records = new OfferRecords()
  for (let i = 0; i < KEYS_PER_THREAD + 5; i++) records.claim('thread-a', `diff:turn-${i}`)
  const restored = OfferRecords.restore(JSON.parse(JSON.stringify(records)))
  expect(restored.claim('thread-a', `diff:turn-${KEYS_PER_THREAD + 4}`)).toBe(false)
  expect(restored.toJSON()[0]![1].length).toBe(KEYS_PER_THREAD)

  const many = new OfferRecords()
  for (let i = 0; i < THREADS_KEPT + 3; i++) many.claim(`thread-${i}`, 'diff:turn')
  expect(many.toJSON().length).toBe(THREADS_KEPT)
  expect(many.claim('thread-0', 'diff:turn')).toBe(true)

  expect(OfferRecords.restore('garbage').toJSON()).toEqual([])
  expect(OfferRecords.restore([['thread-a', ['diff:x', 3]], [4, []], 'x']).toJSON()).toEqual([['thread-a', ['diff:x']]])
})

test('the setting reads as off unless it was turned on at a known moment', () => {
  expect(normalizeProactiveSetting(undefined)).toEqual({ enabled: false })
  expect(normalizeProactiveSetting(true)).toEqual({ enabled: false })
  expect(normalizeProactiveSetting({ enabled: true })).toEqual({ enabled: false })
  expect(normalizeProactiveSetting({ enabled: true, since: SINCE })).toEqual({ enabled: true, since: SINCE })
})
