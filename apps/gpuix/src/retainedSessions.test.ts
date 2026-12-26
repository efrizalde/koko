import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { emptyThreadState, type Block, type ThreadState } from '../../../packages/koko-client/src/transcript.ts'
import type { Thread, ThreadsGetResult } from '../../../packages/koko-client/src/types.ts'
import { forgetWarm, measurePayloads, putPrefetched } from './transcript/warm.ts'

// Synthetic data only; nothing here reads or writes the user's config, cache or daemon.
const keys = ['KOKO_URL', 'KOKO_TOKEN', 'KOKO_TRANSCRIPT_CACHE', 'KOKO_HISTORY_PREFETCH', 'KOKO_THREAD_PREFETCH', 'KOKO_STARTUP_TRACE', 'KOKO_CLIENT_CONFIG_DIR'] as const
const saved = keys.map(key => [key, process.env[key]] as const)
const scratch = mkdtempSync(path.join(tmpdir(), 'koko-retained-'))
Object.assign(process.env, {
  KOKO_URL: 'ws://127.0.0.1:1/ws', KOKO_TOKEN: 'test', KOKO_TRANSCRIPT_CACHE: '0', KOKO_HISTORY_PREFETCH: '0',
  KOKO_THREAD_PREFETCH: '0', KOKO_STARTUP_TRACE: '', KOKO_CLIENT_CONFIG_DIR: scratch,
})

// Deferred so the modules read the environment above.
const app = await import('./state.ts')
const { KokoClient } = await import('../../../packages/koko-client/src/client.ts')
const machines = await import('./machines/index.ts')

const AT = '2026-10-01T00:00:00Z'
const SECRET = 'synthetic-secret-text'
const fakeHub = {
  machineCount: 1, localMachineId: undefined, beginPrimary() {}, releasePrimary() {},
  subscribe() { return () => {} }, onMachinesChanged() { return () => {} }, connections() { return [] },
}
const page = (id: string): ThreadsGetResult => ({
  thread: { id, title: id, status: id.startsWith('run') ? 'running' : 'idle', last_seq: 1, project_id: 'p', updated_at: AT, provider: { kind: 'claude-code', instance: 'default' } } as unknown as Thread,
  transcript: [{ role: 'user', id: `${id}-m`, turn_id: 'turn', at: AT, seq: 1, message: { text: SECRET.repeat(100) } }],
  pending_approvals: [],
  as_of_seq: 1,
} as unknown as ThreadsGetResult)

const rows = (count: number, text = 'x'): ThreadState => ({
  ...emptyThreadState(),
  blocks: Array.from({ length: count }, (_, i) => ({ kind: 'image', id: `i${i}`, turnId: 't', at: AT, seq: i, source: text }) as unknown as Block),
})

let spies: { mockRestore(): void }[] = []
beforeEach(async () => {
  spies = [
    spyOn(machines, 'machineHub').mockReturnValue(fakeHub as never),
    spyOn(KokoClient.prototype, 'connect').mockImplementation(() => {}),
  ]
  await app.connect()
  const owner = app.getClient() as unknown as { call: unknown; subscribeEvents: unknown }
  owner.call = (_method: string, params: { thread_id: string }) => Promise.resolve(page(params.thread_id))
  owner.subscribeEvents = (_params: unknown, _handler: unknown, onSubscribed?: (head: number, replay: object) => void, onReady?: (head: number, resumed: boolean) => void) => {
    onSubscribed?.(1, { resumed: false, supported: true })
    onReady?.(1, false)
    return { unsubscribe() {} }
  }
})
afterEach(() => {
  app.resetClient()
  forgetWarm()
  app.set({ selectedId: null, selectedMachineId: undefined, open: emptyThreadState() })
  for (const spy of spies) spy.mockRestore()
})
afterAll(() => {
  for (const [key, value] of saved) if (value === undefined) delete process.env[key]; else process.env[key] = value
  rmSync(scratch, { recursive: true, force: true })
})

test('a shared block list counts once and empty states not at all', () => {
  const one = rows(3)
  const seen = new Set<Block[]>()
  expect(measurePayloads([one, { ...one }, emptyThreadState()], seen)).toMatchObject({ threads: 1, blocks: 3, partial: false })
  expect(measurePayloads([one], seen)).toEqual({ threads: 0, blocks: 0, kb: 0, partial: false })
})

test('long text costs no more visits than short text', () => {
  const small = measurePayloads([rows(10)], new Set(), 500)
  const large = measurePayloads([rows(10, 'x'.repeat(1_000_000))], new Set(), 500)
  expect(small.partial).toBe(false)
  expect(large.partial).toBe(false)
  expect(large.kb).toBeGreaterThan(19_000)
})

test('a spent visit budget is reported, with exact counts', () => {
  expect(measurePayloads([rows(1000), rows(1000)], new Set(), 100)).toMatchObject({ threads: 2, blocks: 2000, partial: true })
})

test('retained payloads split by shown, hidden and prefetched, without ids or text', async () => {
  await app.selectThread('idle-a')
  await app.selectThread('run-b')
  await app.selectThread('idle-c')
  putPrefetched('local:next', { lastSeq: 1, data: rows(4) })
  let totals = app.retainedPayloads()
  expect(totals.shown).toMatchObject({ threads: 1, blocks: 1 })
  expect(totals.hiddenIdle).toMatchObject({ threads: 1, blocks: 1 })
  expect(totals.hiddenRunning).toMatchObject({ threads: 1, blocks: 1 })
  expect(totals.prefetched).toMatchObject({ threads: 1, blocks: 4 })
  expect(totals.hiddenIdle.kb).toBeGreaterThan(0)
  const line = JSON.stringify(totals)
  for (const leak of [SECRET, 'idle-a', 'run-b', 'local']) expect(line).not.toContain(leak)

  await app.selectThread('idle-a')
  totals = app.retainedPayloads()
  expect(totals.shown.threads).toBe(1)
  expect(totals.hiddenIdle.threads).toBe(1)
  expect(totals.hiddenRunning.threads).toBe(1)

  app.releaseOpenTranscripts()
  expect(app.retainedPayloads()).toMatchObject({ shown: { blocks: 0 }, hiddenIdle: { blocks: 0 }, hiddenRunning: { blocks: 0 } })
})

test('closing a pane releases its cached snapshot even without a subsequent redraw', () => {
  app.createPane('side')
  app.setPane('side', { open: rows(3) })
  const before = app.getPaneState('side')
  expect(before.open.blocks.length).toBe(3)
  app.closePaneState('side')
  expect(app.retainedPayloads().closedPanes.blocks).toBe(0)
  const missing = app.getPaneState('side')
  expect(missing.open.blocks).toHaveLength(0)
  expect(app.getPaneState('side')).toBe(missing)
  app.createPane('side')
  expect(app.getPaneState('side')).not.toBe(before)
  app.closePaneState('side')
})
