import { expect, test } from 'bun:test'
import { createHeldChats, heldAttachments, MissingAttachmentError, type HeldOutcome } from './heldChat.ts'

// A new chat too large to queue waits in the app: nothing is copied or created while its machine is
// away, the return copies each attachment once and creates the chat with its composed ids, a drop
// mid-copy retries on the next return, and a missing attachment fails naming the file.
const MiB = 1024 * 1024
const params = (threadId: string) => ({
  thread_id: threadId as never,
  message_id: 'message-1',
  message: {
    parts: [
      { type: 'text' as const, text: 'look' },
      { type: 'attachment' as const, asset_id: 'asset-a', name: 'a.bin', media_type: 'application/octet-stream', size: 40 * MiB },
      { type: 'attachment' as const, asset_id: 'asset-b', name: 'b.bin', media_type: 'application/octet-stream', size: 30 * MiB },
      { type: 'attachment' as const, asset_id: 'asset-a', name: 'a.bin', media_type: 'application/octet-stream', size: 40 * MiB },
    ],
  },
})
const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
const offline = () => Object.assign(new Error('away is offline'), { name: 'OfflineError' })

function harness() {
  let reachable = false
  let listener: (() => void) | null = null
  const copied: string[] = []
  const created: string[] = []
  const outcomes: HeldOutcome[] = []
  let copyImpl: (assetId: string) => Promise<void> = async () => {}
  let createImpl: () => Promise<unknown> = async () => ({})
  const held = createHeldChats({
    reachable: () => reachable,
    onMachinesChanged: (next) => { listener = next; return () => { listener = null } },
    copyAttachment: async (_machineId, attachment) => { copied.push(attachment.asset_id); await copyImpl(attachment.asset_id) },
    create: async (_machineId, heldParams) => { created.push(heldParams.thread_id); return createImpl() },
  })
  return {
    held, copied, created, outcomes,
    hold: (threadId: string) => held.hold('away' as never, params(threadId) as never, (outcome) => outcomes.push(outcome)),
    arrive: async () => { reachable = true; listener?.(); await tick() },
    leave: () => { reachable = false },
    setCopy: (impl: (assetId: string) => Promise<void>) => { copyImpl = impl },
    setCreate: (impl: () => Promise<unknown>) => { createImpl = impl },
    watching: () => listener !== null,
  }
}

test('attachments are listed once per distinct asset', () => {
  expect(heldAttachments(params('thread-1') as never).map((a) => a.asset_id)).toEqual(['asset-a', 'asset-b'])
})

test('a held chat waits while the machine is away, then copies and creates on its return', async () => {
  const h = harness()
  h.hold('thread-1')
  await tick()
  expect(h.copied).toEqual([])
  expect(h.created).toEqual([])
  expect(h.outcomes).toEqual([])
  expect(h.held.size()).toBe(1)
  await h.arrive()
  expect(h.copied).toEqual(['asset-a', 'asset-b'])
  expect(h.created).toEqual(['thread-1'])
  expect(h.outcomes).toEqual([{ state: 'created' }])
  expect(h.held.size()).toBe(0)
  expect(h.watching()).toBe(false)
})

test('a drop mid-copy waits and retries the whole copy on the next return', async () => {
  const h = harness()
  let drops = 1
  h.setCopy(async (assetId) => { if (assetId === 'asset-b' && drops-- > 0) throw offline() })
  h.hold('thread-2')
  await h.arrive()
  expect(h.created).toEqual([])
  expect(h.outcomes).toEqual([])
  expect(h.held.size()).toBe(1)
  h.leave()
  await h.arrive()
  // The first attachment copies again under the same asset id, so nothing duplicates on the target.
  expect(h.copied).toEqual(['asset-a', 'asset-b', 'asset-a', 'asset-b'])
  expect(h.created).toEqual(['thread-2'])
  expect(h.outcomes).toEqual([{ state: 'created' }])
})

test('a lost create reply retries with the same ids instead of failing', async () => {
  const h = harness()
  let lost = 1
  h.setCreate(async () => { if (lost-- > 0) throw Object.assign(new Error('closed'), { name: 'ConnectionClosedError' }); return {} })
  h.hold('thread-3')
  await h.arrive()
  expect(h.outcomes).toEqual([])
  h.leave()
  await h.arrive()
  expect(h.created).toEqual(['thread-3', 'thread-3'])
  expect(h.outcomes).toEqual([{ state: 'created' }])
})

test('a missing local attachment fails plainly, naming the file, and never creates', async () => {
  const h = harness()
  h.setCopy(async (assetId) => { if (assetId === 'asset-b') throw new MissingAttachmentError('b.bin') })
  h.hold('thread-4')
  await h.arrive()
  expect(h.created).toEqual([])
  expect(h.outcomes).toHaveLength(1)
  expect(h.outcomes[0]).toMatchObject({ state: 'failed' })
  if (h.outcomes[0]?.state === 'failed') expect((h.outcomes[0].error as Error).message).toContain('b.bin')
  expect(h.held.size()).toBe(0)
})

test('a create the machine refuses fails with its reason', async () => {
  const h = harness()
  h.setCreate(async () => { throw new Error('no such project on that machine') })
  h.hold('thread-5')
  await h.arrive()
  expect(h.outcomes).toHaveLength(1)
  if (h.outcomes[0]?.state === 'failed') expect((h.outcomes[0].error as Error).message).toBe('no such project on that machine')
})

test('holding the same thread twice is one wait, reported once', async () => {
  const h = harness()
  h.hold('thread-6')
  h.hold('thread-6')
  expect(h.held.size()).toBe(1)
  await h.arrive()
  expect(h.created).toEqual(['thread-6'])
  expect(h.outcomes).toHaveLength(1)
})
