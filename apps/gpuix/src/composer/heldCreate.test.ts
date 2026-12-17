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
const target = {
  endpoint: { url: 'ws://127.0.0.1:2/ws', token: 'test' },
  call: async (method: string, params: { thread_id: string }) => {
    calls.push(`target:${method}:${params.thread_id}`)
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
