import { afterAll, expect, mock, test } from 'bun:test'

// Review 2026-10-21: a second Enter while the first send was still unanswered went to the queue, and `queue.add` on a
// thread that is not running yet starts its turn at once, so on a worktree thread (whose send takes seconds) it overtook
// the first. Queueing now returns as soon as the row shows (#2185): delivery runs in the background, chained per thread
// behind the earlier send and the follow-ups queued before it, so the composer never waits and nothing overtakes.
const calls: string[] = []
let answerSend = () => {}
let queueAdd: (text: string) => Promise<unknown> = () => Promise.resolve({})
const textOf = (params: { message?: { parts?: { type: string; text?: string }[] } }) =>
  params.message?.parts?.find((part) => part.type === 'text')?.text ?? ''
const client = {
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  call: (method: string, params: never) => {
    calls.push(method === 'queue.add' || method === 'threads.steer' ? `${method}:${textOf(params)}` : method)
    if (method === 'threads.send') return new Promise(resolve => { answerSend = () => { calls.push('threads.send answered'); resolve({}) } })
    if (method === 'queue.add') return queueAdd(textOf(params))
    if (method === 'queue.list') return Promise.resolve({ messages: [] })
    return Promise.resolve({})
  },
}
const real = { ...(await import('../state.ts')) }
mock.module('../state.ts', () => ({ ...real, getClient: () => client, localClient: () => client, threadClient: () => client, projectClient: () => client }))
afterAll(() => { mock.module('../state.ts', () => real) })
const { getData, onComposerRestore, retryPending, sendToThread } = await import('./store.ts')
const { pendingFor } = await import('./pending.ts')
const message = (text: string) => ({ parts: [{ type: 'text' as const, text }] })
const tick = () => new Promise(resolve => setTimeout(resolve, 10))

test('a queued or steered follow-up reaches the daemon only after the send before it is answered', async () => {
  await sendToThread('thread-a' as never, message('first'), 'send')
  // Both submit at once, while the send is still unanswered.
  await sendToThread('thread-a' as never, message('second'), 'queue')
  await sendToThread('thread-a' as never, message('third'), 'steer')
  await tick()
  expect(calls).toEqual(['threads.send'])
  answerSend()
  await tick()
  expect(calls.slice(0, 2)).toEqual(['threads.send', 'threads.send answered'])
  expect(calls.slice(2).sort()).toEqual(['queue.add:second', 'queue.list', 'threads.steer:third'])
  // Another thread is not held up by it.
  calls.length = 0
  await sendToThread('thread-b' as never, message('elsewhere'), 'queue')
  await tick()
  expect(calls[0]).toBe('queue.add:elsewhere')
})

test('a delayed queue reply blocks neither the next follow-ups nor a steer, and order holds', async () => {
  calls.length = 0
  const land: (() => void)[] = []
  queueAdd = () => new Promise(resolve => { land.push(() => resolve({})) })
  // Each returns at once even though no queue.add has answered.
  await sendToThread('thread-c' as never, message('one'), 'queue')
  await sendToThread('thread-c' as never, message('two'), 'queue')
  await sendToThread('thread-c' as never, message('three'), 'queue')
  await tick()
  // Only the first delivery is out; the rows already show in order.
  expect(calls).toEqual(['queue.add:one'])
  expect(getData().queued['thread-c' as never]?.map((m) => textOf(m))).toEqual(['one', 'two', 'three'])
  // A steer is not held behind the queued deliveries.
  await sendToThread('thread-c' as never, message('steer now'), 'steer')
  await tick()
  expect(calls).toEqual(['queue.add:one', 'threads.steer:steer now'])
  land.shift()?.()
  await tick()
  expect(calls.filter((c) => c.startsWith('queue.add'))).toEqual(['queue.add:one', 'queue.add:two'])
  land.shift()?.()
  await tick()
  expect(calls.filter((c) => c.startsWith('queue.add'))).toEqual(['queue.add:one', 'queue.add:two', 'queue.add:three'])
  land.shift()?.()
  await tick()
  queueAdd = () => Promise.resolve({})
})

test('a failed queue delivery keeps the message as a failed block, and Retry queues it again', async () => {
  calls.length = 0
  queueAdd = () => Promise.reject(new Error('daemon refused'))
  const restored: unknown[] = []
  const stop = onComposerRestore('main:thread:thread-e', (draft) => restored.push(draft))
  const id = await sendToThread('thread-e' as never, message('keep this'), 'queue')
  await tick()
  stop()
  // No draft is handed back over whatever was typed meanwhile; the block holds the text.
  expect(restored).toHaveLength(0)
  expect(getData().queued['thread-e' as never] ?? []).toHaveLength(0)
  const failed = pendingFor('thread-e' as never).find((p) => p.id === id)
  expect(failed?.state).toBe('failed')
  expect(failed?.delivery).toBe('queue')
  expect(failed?.error).toContain('Your message is saved.')
  queueAdd = () => Promise.resolve({})
  retryPending('thread-e' as never, id)
  await tick()
  expect(calls).toContain('queue.add:keep this')
  expect(pendingFor('thread-e' as never).find((p) => p.id === id)).toBeUndefined()
})
