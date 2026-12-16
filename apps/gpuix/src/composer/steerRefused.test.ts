import { afterAll, expect, mock, test } from 'bun:test'

// A composer steer names the running turn from the open transcript. When that
// turn ended in flight, the daemon refuses it before recording anything and
// the message queues behind the follow-ups already waiting, in sent order,
// instead of starting a turn ahead of them or staying a failed bubble.
const calls: { method: string; params: Record<string, unknown> }[] = []
const queuedFirst = { id: 'q1', thread_id: 'thread-s', message: { parts: [{ type: 'text', text: 'queued first' }] } }
let queued: unknown[] = [queuedFirst]
const client = {
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  call: (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params })
    if (method === 'threads.steer')
      return Promise.reject(Object.assign(new Error('That turn has ended'), {
        data: { problem: { kind: 'conflict', subject: 'steer_turn_ended', retryable: false } },
      }))
    if (method === 'queue.add') {
      queued = [...queued, params]
      return Promise.resolve({})
    }
    if (method === 'queue.list') return Promise.resolve({ messages: queued })
    return Promise.resolve({})
  },
}
const real = { ...await import('../state.ts') }
mock.module('../state.ts', () => ({
  ...real,
  getClient: () => client,
  localClient: () => client,
  threadClient: () => client,
  projectClient: () => client,
  getState: () => ({
    ...real.getState(),
    open: {
      ...real.getState().open,
      thread: { id: 'thread-s', status: 'running' },
      blocks: [{ kind: 'user', turnId: 'turn-1' }, { kind: 'assistant', turnId: 'turn-1' }],
    },
  }),
}))
const { getData, sendToThread } = await import('./store.ts')
const { pendingFor } = await import('./pending.ts')

afterAll(() => { mock.module('../state.ts', () => real) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

test('a refused named steer queues behind the waiting follow-ups', async () => {
  const id = await sendToThread('thread-s' as never, { parts: [{ type: 'text', text: 'steer this' }] }, 'steer')
  await tick()
  const steer = calls.find((c) => c.method === 'threads.steer')
  expect(steer?.params.expected_turn_id).toBe('turn-1')
  expect(calls.map((c) => c.method)).toEqual(['threads.steer', 'queue.add', 'queue.list'])
  expect(calls[1]?.params.id).toBe(id)
  expect(pendingFor('thread-s' as never).find((p) => p.id === id)).toBeUndefined()
  expect(getData().queued['thread-s' as never]?.map((m) => m.id)).toEqual(['q1', id])
})
