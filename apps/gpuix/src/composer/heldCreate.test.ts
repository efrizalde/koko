import { afterAll, expect, mock, test } from 'bun:test'

// `createOnMachine` for an away machine: attachments over the queued-send limit hold the chat in
// the app (no outbox write), at or under it queues as before, and an enqueue refused for that
// limit holds instead of failing. When the machine returns, the held chat copies its attachments
// under their own asset ids and creates there with the composed ids.
const MiB = 1024 * 1024
const calls: string[] = []
const uploads: { assetId: string | undefined; name: string | undefined }[] = []
let enqueue: () => Promise<unknown> = () => Promise.resolve({ id: 'item-1' })
let reachable = false
let machinesListener: (() => void) | null = null
const local = {
  endpoint: { url: 'ws://127.0.0.1:1/ws', token: 'test' },
  call: (method: string) => {
    calls.push(`local:${method}`)
    if (method === 'outbox.enqueue') return enqueue()
    return Promise.reject(new Error(`unexpected ${method}`))
  },
  fetch: async (path: string) => {
    calls.push(`local:GET ${path}`)
    return new Response(new Uint8Array([1, 2, 3]))
  },
}
let targetFails: Error | null = null
const target = {
  endpoint: { url: 'ws://127.0.0.1:2/ws', token: 'test' },
  call: async (method: string, params: { thread_id: string }) => {
    calls.push(`target:${method}:${params.thread_id}`)
    if (targetFails) throw targetFails
    return { id: params.thread_id }
  },
  fetch: async (path: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>
    calls.push(`target:POST ${path}`)
    uploads.push({ assetId: headers['x-koko-upload-id'], name: headers['x-koko-filename'] })
    return Response.json({ id: headers['x-koko-upload-id'], name: headers['x-koko-filename'], media_type: 'application/octet-stream', size: 3 })
  },
}
const realState = { ...await import('../state.ts') }
mock.module('../state.ts', () => ({ ...realState, localClient: () => local, refreshLists: async () => {} }))
const realMachines = { ...await import('../machines/index.ts') }
mock.module('../machines/index.ts', () => ({
  ...realMachines,
  clientFor: () => target,
  machineHub: () => ({ onMachinesChanged: (listener: () => void) => { machinesListener = listener; return () => { machinesListener = null } } }),
}))
const realAway = { ...await import('../machines/away.ts') }
mock.module('../machines/away.ts', () => ({ ...realAway, machineLive: () => reachable }))
const { createOnMachine } = await import('./store.ts')
const { newChats } = await import('./newChats.ts')
const { addPending, pendingFor } = await import('./pending.ts')
const { optimisticThread } = await import('../../../../packages/koko-client/src/newChat.ts')
const { ConnectionClosedError, OutcomeUnknownError } = await import('../../../../packages/koko-client/src/client.ts')
const { OfflineError } = await import('../../../../packages/koko-client/src/machines.ts')

afterAll(() => {
  mock.module('../state.ts', () => realState)
  mock.module('../machines/index.ts', () => realMachines)
  mock.module('../machines/away.ts', () => realAway)
})
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const attachment = (asset_id: string, size: number) => ({ type: 'attachment' as const, asset_id, name: `${asset_id}.bin`, media_type: 'application/octet-stream', size })
const params = (threadId: string, parts: unknown[]) => ({
  thread_id: threadId,
  message_id: `message-${threadId}`,
  provider: { kind: 'codex', instance: 'default' },
  permission_mode: 'supervised',
  message: { parts: [{ type: 'text', text: 'look' }, ...parts] },
}) as never
const away = { machineId: 'away' as never, state: 'offline' as const }

test('over the queued limit, the chat is held in the app and nothing is enqueued', async () => {
  calls.length = 0
  const result = await createOnMachine(away, params('thread-held', [attachment('asset-a', 40 * MiB), attachment('asset-b', 30 * MiB)]))
  expect(result).toEqual({ queued: { held: true } })
  expect(calls).toEqual([])
})

test('at the queued limit, the chat queues through the outbox exactly as before', async () => {
  calls.length = 0
  enqueue = () => Promise.resolve({ id: 'item-at-limit' })
  const result = await createOnMachine(away, params('thread-queued', [attachment('asset-a', 25 * MiB), attachment('asset-b', 25 * MiB)]))
  expect(result).toEqual({ queued: { outboxId: 'item-at-limit' } })
  expect(calls).toEqual(['local:outbox.enqueue'])
})

test('an enqueue refused for the queued limit holds the chat instead of failing it', async () => {
  calls.length = 0
  enqueue = () => Promise.reject(Object.assign(new Error('The attachments of this message total 70 MB; a message queued for an away machine can carry up to 50 MB.'), {
    data: { problem: { kind: 'invalid_input', subject: 'attachments', title: 'Too many attachments to queue' } },
  }))
  // The composer's count is under the limit; the daemon's count of what it holds was not.
  const result = await createOnMachine(away, params('thread-refused', [attachment('asset-c', 10 * MiB)]))
  expect(result).toEqual({ queued: { held: true } })
  expect(calls).toEqual(['local:outbox.enqueue'])
})

test('when the machine returns, the held chat copies its attachments and creates there', async () => {
  const message = { parts: [{ type: 'text' as const, text: 'look' }] }
  const thread = optimisticThread({ id: 'thread-held' as never, projectId: 'p1' as never, provider: { kind: 'codex', instance: 'default' }, permissionMode: 'supervised', message })
  addPending({ id: 'message-thread-held', threadId: 'thread-held' as never, message, at: new Date().toISOString(), delivery: 'send', state: 'waiting', held: true, machineId: 'away' as never })
  await newChats.start(
    { threadId: 'thread-held' as never, messageId: 'message-thread-held' as never, message, worktree: false, thread, machineId: 'away' as never, machineName: 'away' },
    async () => ({ queued: { held: true } }),
  )
  calls.length = 0
  uploads.length = 0
  reachable = true
  machinesListener?.()
  await tick()
  // Each held chat copies its own attachments under their asset ids; chats deliver side by side.
  expect([...uploads].sort((a, b) => String(a.assetId).localeCompare(String(b.assetId)))).toEqual([
    { assetId: 'asset-a', name: 'asset-a.bin' },
    { assetId: 'asset-b', name: 'asset-b.bin' },
    { assetId: 'asset-c', name: 'asset-c.bin' },
  ])
  expect(calls).toContain('target:threads.create:thread-held')
  expect(newChats.get('thread-held' as never)?.state).toBe('created')
  expect(pendingFor('thread-held' as never).find((p) => p.id === 'message-thread-held')).toMatchObject({ state: 'accepted', held: false })
})

// #534: a machine that is online at send time and goes away while the create is out. The proxy only says
// `OfflineError` when it already knows; a drop mid-call comes back from the connection itself.
const online = { machineId: 'online' as never, state: 'online' as const }

test('a create whose connection drops before or after sending queues with the same ids', async () => {
  for (const [name, error] of [
    ['offline', new OfflineError('online', false)],
    ['closed', new ConnectionClosedError('Connection interrupted')],
    ['unknown', new OutcomeUnknownError()],
  ] as const) {
    calls.length = 0
    targetFails = error
    enqueue = () => Promise.resolve({ id: `item-${name}` })
    const result = await createOnMachine(online, params(`thread-${name}`, []))
    expect(result).toEqual({ queued: { outboxId: `item-${name}` } })
    // The create went out first, then the outbox write: never queued without trying the machine.
    expect(calls).toEqual([`target:threads.create:thread-${name}`, 'local:outbox.enqueue'])
  }
  targetFails = null
})

test('an unknown outcome without a message id, or an answer from the daemon, fails instead of queueing', async () => {
  calls.length = 0
  targetFails = new OutcomeUnknownError()
  const bare = { ...(params('thread-bare', []) as object), message_id: undefined } as never
  await expect(createOnMachine(online, bare)).rejects.toBeInstanceOf(OutcomeUnknownError)
  targetFails = Object.assign(new Error('Choose a project to run this chat in.'), { code: -32602 })
  await expect(createOnMachine(online, params('thread-refused-there', []))).rejects.toThrow('Choose a project')
  expect(calls).toEqual(['target:threads.create:thread-bare', 'target:threads.create:thread-refused-there'])
  targetFails = null
})

test('a failed queue write after a mid-create drop fails the chat with its message kept for Retry', async () => {
  targetFails = new ConnectionClosedError('Connection interrupted')
  enqueue = () => Promise.reject(new Error('disk is full'))
  const message = { parts: [{ type: 'text' as const, text: 'look' }] }
  const thread = optimisticThread({ id: 'thread-write-fails' as never, projectId: 'p1' as never, provider: { kind: 'codex', instance: 'default' }, permissionMode: 'supervised', message })
  const chat = await newChats.start(
    { threadId: 'thread-write-fails' as never, messageId: 'message-thread-write-fails' as never, message, worktree: false, thread, machineId: 'online' as never, machineName: 'online' },
    (first, messageId) => createOnMachine(online, { ...(params('thread-write-fails', []) as object), message: first, message_id: messageId } as never),
  )
  expect(chat.state).toBe('failed')
  expect(chat.message).toEqual(message)
  // Retry once the disk has room queues the same chat.
  enqueue = () => Promise.resolve({ id: 'item-retried' })
  const retried = await newChats.retry('thread-write-fails' as never)
  expect(retried?.state).toBe('waiting')
  targetFails = null
})
