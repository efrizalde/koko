import assert from 'node:assert/strict'
import { KokoClient, type ConnectionStatus } from '../../../../packages/koko-client/src/client.ts'
import { TranscriptCache } from '../../../../packages/koko-client/src/transcriptCache.ts'
import { emptyThreadState, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { Project, Thread } from '../../../../packages/koko-client/src/types.ts'

const dir = process.env.KOKO_CLIENT_CONFIG_DIR!
const url = process.env.KOKO_URL!
const thread = {
  id: 'warm-thread', project_id: 'project-1', title: 'Warm restore', provider: { kind: 'claude-code', instance: 'default' },
  status: 'idle', last_seq: 1000, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
} as unknown as Thread
const project = { id: 'project-1', name: 'Project', path: '/tmp/project-1', is_git: false, created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' } as unknown as Project

const { transcriptCache } = await import('../transcript/diskCache.ts')
const cache = transcriptCache(() => dir)
const machine = `env:${url}`
const cached = { ...emptyThreadState(), thread, blocks: [{ kind: 'assistant', id: 'cached-reply', seq: 999, at: '2026-01-01T00:00:00Z', turnId: 'turn-1', messageId: 'message-1', origin: { kind: 'root' }, text: 'Cached answer', complete: true }], lastSeq: 1000, loaded: true, nextBeforeSeq: null } as unknown as ThreadState
cache.schedule(machine, thread.id, () => ({ lastSeq: 1000, data: cached }))
await cache.flush()
assert.equal((await cache.load(machine, thread.id))?.lastSeq, 1000, 'seed the warm transcript cache')

let scheduled = 0, reads = 0
const proto = TranscriptCache.prototype as unknown as { schedule: (machineId: string, threadId: string, read: () => unknown) => void }
const original = proto.schedule
proto.schedule = function (this: unknown, machineId: string, threadId: string, read: () => unknown) {
  scheduled++
  return original.call(this, machineId, threadId, () => { reads++; return read() })
}

let status!: (status: ConnectionStatus) => void
const calls: string[] = []
KokoClient.prototype.connect = () => {}
KokoClient.prototype.close = () => {}
KokoClient.prototype.onStatus = callback => { status = callback; return () => {} }
KokoClient.prototype.onNotification = () => () => {}
KokoClient.prototype.call = ((method: string) => {
  calls.push(method)
  if (method === 'projects.list') return Promise.resolve({ projects: [project] })
  if (method === 'threads.list') return Promise.resolve({ threads: [thread], activity: [], head_seq: 1000 })
  return Promise.reject(Error(`unexpected RPC ${method}`))
}) as typeof KokoClient.prototype.call
KokoClient.prototype.subscribeEvents = ((_params: unknown, _handler: unknown, onSubscribed?: (head: number, replay: { resumed: boolean; supported: boolean }) => void) => {
  queueMicrotask(() => onSubscribed?.(1000, { resumed: true, supported: true }))
  return { unsubscribe() {}, lastSeq: 1000 }
}) as typeof KokoClient.prototype.subscribeEvents

const { connect, getState, selectPaneThread, flushTranscriptCache, setThreadOpen } = await import('../state.ts')
await connect()
status('open')
const deadline = Date.now() + 2000
while (!getState().listsLoaded && Date.now() < deadline) await Bun.sleep(1)
assert.ok(getState().listsLoaded)
await selectPaneThread('main', thread.id)
assert.equal(getState().open.loaded, true, 'the cached thread opens')
assert.equal(getState().open.blocks.length, 1, 'the cached blocks are shown')
assert.equal(calls.includes('threads.get'), false, 'a capable daemon resumes the warm copy without a page fetch')
assert.equal(scheduled, 0, 'an unchanged warm restore does not schedule a cache write')
assert.equal(reads, 0)
setThreadOpen(thread.id, { ...getState().open, lastSeq: 1001 })
assert.equal(scheduled, 1, 'a changed transcript still schedules its cache write')
await flushTranscriptCache()
assert.equal(reads, 1, 'the changed transcript writes to the cache')
