// A record thread only audits tool calls another machine made here: list reads hide it, and a live
// event must never surface it in the panel either.
import { expect, test } from 'bun:test'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { getState, set } from '../state.ts'
import { upsertThread } from './live.ts'
import { getNav, setNav } from './store.ts'

const thread = (id: string, extra: Record<string, unknown> = {}): Thread =>
  ({
    id,
    project_id: 'p1',
    title: id,
    status: 'idle',
    pinned: false,
    last_seq: 5,
    updated_at: '2026-10-02T00:00:00Z',
    provider: { kind: 'claude-code' },
    permission_mode: 'supervised',
    ...extra,
  }) as unknown as Thread

const inbound = { machine_id: 'other-1', thread_id: 'caller', title: 'Parent on other' }

test('a live event never lists a record thread, and removes one somehow listed', () => {
  set({ threads: [thread('mine')] })
  upsertThread(thread('record', { inbound, status: 'running' }))
  expect(getState().threads.map((t) => t.id)).toEqual(['mine'])

  // Somehow listed (a stray path): the next live event takes the row back out.
  set({ threads: [thread('record', { inbound }), thread('mine')] })
  upsertThread(thread('record', { inbound, last_seq: 6 }))
  expect(getState().threads.map((t) => t.id)).toEqual(['mine'])

  // A normal thread still lists through the same path.
  upsertThread(thread('fresh'))
  expect(getState().threads.map((t) => t.id).sort()).toEqual(['fresh', 'mine'])
})

test('a newer live revision reopens a settled thread even with identical list metadata', () => {
  const { threads } = getState()
  const { settled } = getNav()
  try {
    set({ threads: [thread('done')] })
    setNav({ settled: { done: { seq: 5, at: 100 } } })
    upsertThread(thread('done', { last_seq: 4 }))
    expect(getNav().settled.done?.seq).toBe(5)
    upsertThread(thread('done', { last_seq: 6 }))
    expect(getNav().settled.done).toBeUndefined()
  } finally {
    set({ threads })
    setNav({ settled })
  }
})
