import { afterAll, expect, mock, test } from 'bun:test'
import { OfflineError } from '../../../../packages/koko-client/src/machines.ts'

// A send, steer or queued follow-up to a machine that is away is accepted only after this machine's
// outbox write lands: waiting shows then and not before, and a failed write hands the draft back
// with no bubble left behind.
const calls: string[] = []
let enqueue: () => Promise<unknown> = () => Promise.resolve({ id: 'item-1' })
let local: unknown = null
const client = {
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  call: (method: string) => {
    calls.push(method)
    if (method === 'outbox.enqueue') return enqueue()
    if (method === 'queue.list') return Promise.resolve({ messages: [] })
    return Promise.reject(new OfflineError('m2', true, 'm2 is offline. Try again when it reconnects.'))
  },
}
local = client
// Copy the exports: the module namespace has live bindings that mock.module replaces.
const real = { ...await import('../state.ts') }
mock.module('../state.ts', () => ({
  ...real,
  getClient: () => local,
  localClient: () => local,
  threadClient: () => client,
  projectClient: () => client,
  machineOfThreadId: () => 'm2',
}))
const { getData, onComposerRestore, rememberSentDraft, sendToThread } = await import('./store.ts')
const { pendingFor } = await import('./pending.ts')

// Other test files share this process: give them the real module back, or
// this file's machineOfThreadId stub leaks into theirs.
afterAll(() => { mock.module('../state.ts', () => real) })
const message = (text: string) => ({ parts: [{ type: 'text' as const, text }] })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

test('a steer to an away machine waits in the outbox, shown waiting only after the write lands', async () => {
  let land = () => {}
  enqueue = () => new Promise((resolve) => { land = () => resolve({ id: 'item-steer' }) })
  const id = await sendToThread('thread-steer' as never, message('steer this'), 'steer')
  await tick()
  expect(calls).toContain('threads.steer')
  expect(calls).toContain('outbox.enqueue')
  expect(pendingFor('thread-steer' as never).find((p) => p.id === id)?.state).toBe('sending')
  land()
  await tick()
  expect(pendingFor('thread-steer' as never).find((p) => p.id === id)?.state).toBe('waiting')
})

test('a queued follow-up to an away machine waits in the outbox', async () => {
  let land = () => {}
  enqueue = () => new Promise((resolve) => { land = () => resolve({ id: 'item-queue' }) })
  const id = await sendToThread('thread-queue' as never, message('queue this'), 'queue')
  await tick()
  // The row shows at once; waiting shows only once the local write lands.
  expect(getData().queued['thread-queue' as never]?.map((m) => m.id)).toEqual([id])
  expect(pendingFor('thread-queue' as never).find((p) => p.id === id)?.state).toBe('sending')
  land()
  await tick()
  expect(pendingFor('thread-queue' as never).find((p) => p.id === id)?.state).toBe('waiting')
  expect(getData().queued['thread-queue' as never] ?? []).toHaveLength(0)
})

test('a failed local queue write returns the draft and attachments and leaves no bubble', async () => {
  enqueue = () => Promise.reject(new Error('disk full'))
  const restored: unknown[] = []
  const stop = onComposerRestore('main:thread:thread-fail', (draft) => restored.push(draft))
  const parts = [{ type: 'text' as const, text: 'keep me' }]
  rememberSentDraft(parts, { text: 'keep me', attachments: [{ id: 'a1', name: 'a.txt', media_type: 'text/plain', size: 1, label: 'a.txt', path: '/tmp/a.txt' }], references: null })
  const id = await sendToThread('thread-fail' as never, { parts }, 'send')
  await tick()
  stop()
  expect(restored).toHaveLength(1)
  expect((restored[0] as { text: string }).text).toBe('keep me')
  expect((restored[0] as { attachments: unknown[] }).attachments).toHaveLength(1)
  expect(pendingFor('thread-fail' as never).find((p) => p.id === id)).toBeUndefined()
})

test('a queued follow-up whose local write fails hands the draft back, with no bubble or row left', async () => {
  enqueue = () => Promise.reject(new Error('disk full'))
  const restored: unknown[] = []
  const stop = onComposerRestore('main:thread:thread-queue-fail', (draft) => restored.push(draft))
  const parts = [{ type: 'text' as const, text: 'keep this too' }]
  rememberSentDraft(parts, { text: 'keep this too', attachments: [], references: null })
  await sendToThread('thread-queue-fail' as never, { parts }, 'queue')
  await tick()
  stop()
  expect(restored).toHaveLength(1)
  expect((restored[0] as { text: string }).text).toBe('keep this too')
  expect(pendingFor('thread-queue-fail' as never)).toHaveLength(0)
  expect(getData().queued['thread-queue-fail' as never] ?? []).toHaveLength(0)
})

test('a write that lands after a context switch publishes nothing into the new context', async () => {
  let land = () => {}
  enqueue = () => new Promise((resolve) => { land = () => resolve({ id: 'item-switch' }) })
  const id = await sendToThread('thread-switch' as never, message('old context'), 'send')
  await tick()
  local = { endpoint: { url: 'ws://127.0.0.1:2/ws', token: 'other' }, call: client.call }
  land()
  await tick()
  local = client
  expect(pendingFor('thread-switch' as never).find((p) => p.id === id)).toBeUndefined()
})
