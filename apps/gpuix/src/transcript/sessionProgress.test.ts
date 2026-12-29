import { afterEach, expect, test } from 'bun:test'
import { applySessionProgress, clearSessionProgress, getSessionProgress } from './sessionProgress.ts'
import type { ThreadsSessionProgress } from '../../../../packages/koko-client/src/types.ts'

afterEach(() => {
  clearSessionProgress()
})

const progress = (patch: Partial<ThreadsSessionProgress> = {}): ThreadsSessionProgress => ({
  thread_id: 'thread-1',
  turn_id: 'turn-1',
  provider: 'antigravity',
  phase: 'waking',
  ...patch,
})

test('tracks active startup, guards mismatched finishes, and clears per machine', () => {
  expect(getSessionProgress('thread-1')).toBeUndefined()

  applySessionProgress(progress(), 'local')
  expect(getSessionProgress('thread-1')).toEqual(progress())

  // A stale finish from an earlier turn must leave the current startup visible.
  applySessionProgress(progress({ turn_id: 'turn-0', finished: true }), 'local')
  expect(getSessionProgress('thread-1')).toEqual(progress())

  // Remote disconnect clears only that machine's entries.
  applySessionProgress(
    progress({ thread_id: 'thread-2', turn_id: 'turn-2', provider: 'codex', phase: 'starting' }),
    'remote-a',
  )
  clearSessionProgress('remote-a')
  expect(getSessionProgress('thread-2')).toBeUndefined()
  expect(getSessionProgress('thread-1')).toEqual(progress())

  // Matching finish clears the entry.
  applySessionProgress(progress({ finished: true }), 'local')
  expect(getSessionProgress('thread-1')).toBeUndefined()
})
