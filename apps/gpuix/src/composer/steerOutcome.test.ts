import { afterAll, expect, mock, test } from 'bun:test'

// "Steer now" on a queued follow-up reports the daemon's answer for that
// message: `threads.steer` answers `queued: false` when the running turn
// took it and `queued: true` when it could not and the message went back
// to the ordinary queue. A returned message shows in the tray queue, not
// as an accepted bubble beside it; a failure reports as a failure.
const calls: string[] = []
let steerAnswer: () => Promise<unknown> = () => Promise.resolve({ queued: false })
let queuedRows: unknown[] = []
const client = {
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  call: (method: string, params: Record<string, unknown> = {}) => {
    calls.push(method)
    if (method === 'threads.steer') {
      // The daemon queues the fallback under the steer id it was sent.
      return steerAnswer().then(result => {
        if ((result as { queued?: boolean })?.queued) queuedRows = [{ id: params.id, thread_id: 'thread-o', message: params.message }]
        return result
      })
    }
    if (method === 'queue.list') return Promise.resolve({ messages: queuedRows })
    return Promise.resolve({})
  },
}
const real = { ...await import('../state.ts') }
mock.module('../state.ts', () => ({ ...real, getClient: () => client, localClient: () => client, threadClient: () => client, projectClient: () => client }))
const { getData, steerQueued } = await import('./store.ts')
const { pendingFor } = await import('./pending.ts')
afterAll(() => { mock.module('../state.ts', () => real) })

const item = (id: string, text: string) => ({ id, thread_id: 'thread-o', message: { parts: [{ type: 'text' as const, text }] } })
const tick = () => new Promise(resolve => setTimeout(resolve, 20))

test('a confirmed steer reports steered for that message', async () => {
  steerAnswer = () => Promise.resolve({ queued: false })
  const seen: string[] = []
  const sendId = await steerQueued('thread-o' as never, item('q-steered', 'steer this one') as never, (outcome, copy, id) => {
    seen.push(`${outcome}:${id === sendId}:${copy.title}`)
  })
  await tick()
  expect(seen).toEqual(['steered:true:Steered into the current turn'])
  expect(pendingFor('thread-o' as never).find(p => p.id === sendId)?.state).toBe('accepted')
})

test('a steer the turn could not take reports back in the queue and shows there', async () => {
  steerAnswer = () => Promise.resolve({ queued: true })
  const seen: string[] = []
  const sendId = await steerQueued('thread-o' as never, item('q-returned', 'queue this one') as never, (outcome, copy) => {
    seen.push(`${outcome}:${copy.title}:${copy.description.includes('queue this one')}`)
  })
  await tick()
  expect(seen).toEqual(['returned-to-queue:Back in the queue:true'])
  // One representation: the tray row, no accepted bubble beside it.
  expect(pendingFor('thread-o' as never).find(p => p.id === sendId)).toBeUndefined()
  expect(getData().queued['thread-o' as never]?.map(m => m.id)).toEqual([sendId])
})

test('a failed steer reports failure, distinct from queued and unconfirmed', async () => {
  steerAnswer = () => Promise.reject(new Error('daemon refused'))
  const seen: string[] = []
  const sendId = await steerQueued('thread-o' as never, item('q-failed', 'fail this one') as never, outcome => { seen.push(outcome) })
  await tick()
  expect(seen).toEqual(['failed'])
  expect(pendingFor('thread-o' as never).find(p => p.id === sendId)?.state).toBe('failed')
  expect(calls.filter(c => c === 'threads.steer').length).toBe(3)
})
