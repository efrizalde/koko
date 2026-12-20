import { afterAll, afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { KokoClient as Client } from '../../../packages/koko-client/src/client.ts'
import { emptyThreadState, type Block, type ThreadState } from '../../../packages/koko-client/src/transcript.ts'
import type { MachineId, Thread, ThreadEvent, ThreadsGetResult } from '../../../packages/koko-client/src/types.ts'

// Keep every run out of the user's data, cache and prefetch paths.
const savedEnv = {
  KOKO_URL: process.env.KOKO_URL,
  KOKO_TOKEN: process.env.KOKO_TOKEN,
  KOKO_TRANSCRIPT_CACHE: process.env.KOKO_TRANSCRIPT_CACHE,
  KOKO_HISTORY_PREFETCH: process.env.KOKO_HISTORY_PREFETCH,
  KOKO_THREAD_PREFETCH: process.env.KOKO_THREAD_PREFETCH,
  KOKO_STARTUP_TRACE: process.env.KOKO_STARTUP_TRACE,
  KOKO_CLIENT_CONFIG_DIR: process.env.KOKO_CLIENT_CONFIG_DIR,
}
const scratch = mkdtempSync(path.join(tmpdir(), 'koko-state-streaming-'))
process.env.KOKO_URL = 'ws://127.0.0.1:1/ws'
process.env.KOKO_TOKEN = 'test'
process.env.KOKO_TRANSCRIPT_CACHE = '0'
process.env.KOKO_HISTORY_PREFETCH = '0'
process.env.KOKO_THREAD_PREFETCH = '0'
process.env.KOKO_STARTUP_TRACE = ''
process.env.KOKO_CLIENT_CONFIG_DIR = scratch

// The paths are fixed; dynamic imports defer module evaluation until the environment above is in place.
const app = await import('./state.ts')
const { installFrameSource } = await import('./native/frame.ts')
const { KokoClient } = await import('../../../packages/koko-client/src/client.ts')
const machines = await import('./machines/index.ts')

const AT = '2026-10-01T00:00:00Z'
type Stream = { handler: (event: ThreadEvent) => void; stopped: boolean; unsubscribe(): void }
const streams = new Map<string, Stream[]>()
const seqOf = new Map<string, number>()

function createFrameSource() {
  const callbacks = new Map<number, (error: Error | null, event: { timeMs: number }) => void>()
  let next = 0
  return {
    callbacks,
    source: {
      subscribeAnimationFrames(callback: (error: Error | null, event: { timeMs: number }) => void) {
        callbacks.set(++next, callback)
        return next
      },
      acknowledgeAnimationFrame() {},
      unsubscribeAnimationFrames(token: number) { callbacks.delete(token) },
    },
    tick() {
      for (const [, callback] of [...callbacks]) callback(null, { timeMs: 0 })
    },
  }
}

const page = (id: string): ThreadsGetResult => ({
  thread: { id, title: id, status: 'running', last_seq: 10, project_id: 'p', updated_at: AT, provider: { kind: 'claude-code', instance: 'default' } } as unknown as Thread,
  transcript: [],
  pending_approvals: [],
  as_of_seq: 10,
} as unknown as ThreadsGetResult)

const fakeHub = {
  machineCount: 1,
  localMachineId: undefined as string | undefined,
  beginPrimary() {},
  releasePrimary() {},
  subscribe() { return () => {} },
  onMachinesChanged() { return () => {} },
  connections() { return [] },
}

function bindOwner(client: Client) {
  const owner = client as unknown as {
    call(method: string, params: Record<string, unknown>): Promise<unknown>
    subscribeEvents(
      params: { thread_id: string },
      handler: (event: ThreadEvent) => void,
      onSubscribed?: (head: number, replay: { resumed: boolean; supported: boolean }) => void,
      onReady?: (head: number, resumed: boolean) => void,
    ): Stream
  }
  owner.call = (method, params) => method === 'threads.get' ? Promise.resolve(page(params.thread_id as string)) : Promise.reject(new Error(`unexpected call ${method}`))
  owner.subscribeEvents = (params, handler, onSubscribed, onReady) => {
    const stream: Stream = { handler, stopped: false, unsubscribe() { stream.stopped = true } }
    const list = streams.get(params.thread_id) ?? []
    list.push(stream)
    streams.set(params.thread_id, list)
    onSubscribed?.(10, { resumed: false, supported: true })
    onReady?.(10, false)
    return stream
  }
}

function send(threadId: string, event: ThreadEvent) {
  const list = streams.get(threadId) ?? []
  let stream: Stream | undefined
  for (let i = list.length - 1; i >= 0; i--) if (!list[i]!.stopped) { stream = list[i]; break }
  if (!stream) throw new Error(`no live stream for ${threadId}`)
  stream.handler(event)
}

function event(threadId: string, seq: number, kind: ThreadEvent['kind'], fields: Record<string, unknown> = {}): ThreadEvent {
  return { seq, thread_id: threadId, turn_id: 'turn', at: AT, kind, ...fields } as unknown as ThreadEvent
}

function nextSeq(threadId: string) {
  const seq = (seqOf.get(threadId) ?? 10) + 1
  seqOf.set(threadId, seq)
  return seq
}

function delta(threadId: string, kind: 'assistant_text_delta' | 'assistant_thinking_delta' | 'tool_call_output_delta', text: string): ThreadEvent {
  if (kind === 'tool_call_output_delta') return event(threadId, nextSeq(threadId), kind, { tool_call_id: 'tool-1', delta: text })
  return event(threadId, nextSeq(threadId), kind, { message_id: 'message-1', origin: { kind: 'root' }, delta: text })
}

function toolBlock(state: ThreadState) {
  const block = state.blocks.find((item): item is Extract<Block, { kind: 'tool' }> => item.kind === 'tool' && item.call.id === 'tool-1')
  if (!block) throw new Error('missing tool block')
  return block
}

function assistantBlock(state: ThreadState) {
  const block = state.blocks.find((item): item is Extract<Block, { kind: 'assistant' }> => item.kind === 'assistant')
  if (!block) throw new Error('missing assistant block')
  return block
}

let hubSpy: { mockRestore(): void } | undefined
let connectSpy: { mockRestore(): void } | undefined
let frame = createFrameSource()
let emits = 0
const seenEvents: { id: string; seq: number; machineId?: MachineId }[] = []
const openEvents: number[] = []
const stopListeners = [
  app.subscribe(() => { emits++ }),
  app.onThreadEvent((id, item, machineId) => { seenEvents.push({ id, seq: item.seq, ...(machineId ? { machineId } : {}) }) }),
  app.onOpenEvent(item => { openEvents.push(item.seq) }),
]

beforeEach(async () => {
  hubSpy = spyOn(machines, 'machineHub').mockReturnValue(fakeHub as never)
  connectSpy = spyOn(KokoClient.prototype, 'connect').mockImplementation(() => {})
  frame = createFrameSource()
  installFrameSource(frame.source)
  emits = 0
  seenEvents.length = 0
  openEvents.length = 0
  streams.clear()
  seqOf.clear()
  await app.connect()
  bindOwner(app.getClient()!)
  emits = 0
  seenEvents.length = 0
  openEvents.length = 0
})

afterEach(() => {
  app.resetClient()
  app.focusPane(app.DEFAULT_PANE)
  for (const id of app.getPaneIds()) if (id !== app.DEFAULT_PANE) app.closePaneState(id)
  app.set({ selectedId: null, selectedMachineId: undefined, open: emptyThreadState() })
  streams.clear()
  seqOf.clear()
  hubSpy?.mockRestore()
  connectSpy?.mockRestore()
  hubSpy = undefined
  connectSpy = undefined
})

afterAll(() => {
  for (const stop of stopListeners) stop()
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(scratch, { recursive: true, force: true })
})

test('3500 tool-output deltas fold in order and publish once at a frame boundary', async () => {
  await app.selectPaneThread('main', 'tool-thread')
  send('tool-thread', event('tool-thread', nextSeq('tool-thread'), 'tool_call_started', { call: { id: 'tool-1' }, origin: { kind: 'root' } }))
  emits = 0
  seenEvents.length = 0
  openEvents.length = 0

  const payload = '漢字 🌿 '
  for (let i = 0; i < 3500; i++) send('tool-thread', delta('tool-thread', 'tool_call_output_delta', payload))
  const expected = payload.repeat(3500)

  expect(emits).toBe(0)
  expect(frame.callbacks.size).toBe(1)
  expect(seenEvents.map(item => item.seq)).toEqual(Array.from({ length: 3500 }, (_, i) => 12 + i))
  expect(openEvents).toEqual(seenEvents.map(item => item.seq))
  expect(toolBlock(app.getPaneState('main').open).stream).toBe(expected)
  expect(toolBlock(app.getThreadOpen('tool-thread')!).stream).toBe(expected)

  frame.tick()
  expect(emits).toBe(1)
  expect(frame.callbacks.size).toBe(0)
  expect(toolBlock(app.getPaneState('main').open).stream).toBe(expected)
  frame.tick()
  expect(emits).toBe(1)

  send('tool-thread', event('tool-thread', nextSeq('tool-thread'), 'tool_call_completed', { tool_call_id: 'tool-1', output: {}, is_error: false }))
  expect(emits).toBe(2)
  expect(toolBlock(app.getPaneState('main').open).complete).toBe(true)
})

test('interleaved text and tool streams share one frame while keeping each order and focused listener', async () => {
  await app.selectPaneThread('main', 'text-thread')
  app.createPane('side')
  app.focusPane('side')
  await app.selectPaneThread('side', 'stream-thread')
  send('stream-thread', event('stream-thread', nextSeq('stream-thread'), 'tool_call_started', { call: { id: 'tool-1' }, origin: { kind: 'root' } }))
  emits = 0
  seenEvents.length = 0
  openEvents.length = 0

  for (let i = 0; i < 1200; i++) {
    send('text-thread', delta('text-thread', 'assistant_text_delta', `甲${i} `))
    send('stream-thread', delta('stream-thread', 'tool_call_output_delta', `tool${i};`))
  }

  expect(emits).toBe(0)
  expect(frame.callbacks.size).toBe(1)
  expect(assistantBlock(app.getPaneState('main').open).text).toBe(Array.from({ length: 1200 }, (_, i) => `甲${i} `).join(''))
  expect(toolBlock(app.getPaneState('side').open).stream).toBe(Array.from({ length: 1200 }, (_, i) => `tool${i};`).join(''))
  const text = seenEvents.filter(item => item.id === 'text-thread').map(item => item.seq)
  const tool = seenEvents.filter(item => item.id === 'stream-thread').map(item => item.seq)
  expect(text).toEqual(Array.from({ length: 1200 }, (_, i) => 11 + i))
  expect(tool).toEqual(Array.from({ length: 1200 }, (_, i) => 12 + i))
  expect(openEvents).toEqual(tool)

  frame.tick()
  expect(emits).toBe(1)
  expect(frame.callbacks.size).toBe(0)
})

test('16 active streams keep a fresh draft quiet, then only the foreground stream publishes', async () => {
  const ids = Array.from({ length: 16 }, (_, n) => 'worker-' + n)
  for (const id of ids) {
    await app.selectPaneThread('main', id)
    send(id, event(id, nextSeq(id), 'tool_call_started', { call: { id: 'tool-1' }, origin: { kind: 'root' } }))
  }
  await app.selectPaneThread('main', null)
  const burst = () => {
    emits = 0
    seenEvents.length = 0
    openEvents.length = 0
    for (let tick = 0; tick < 120; tick++) {
      for (const id of ids) {
        send(id, delta(id, 'tool_call_output_delta', 'a'))
        send(id, delta(id, 'tool_call_output_delta', 'b'))
      }
      frame.tick()
    }
    expect(seenEvents).toHaveLength(3840)
  }
  burst()
  expect(emits).toBe(0)
  expect(openEvents).toHaveLength(0)
  expect(app.getPaneState('main').selectedId).toBeNull()
  await app.selectPaneThread('main', ids[0]!)
  burst()
  expect(emits).toBe(120)
  expect(openEvents).toHaveLength(240)
  for (const id of ids) expect(toolBlock(app.getThreadOpen(id)!).stream).toBe('ab'.repeat(240))
})

test('a hidden lingering session folds without global publishes and reopens with exact state', async () => {
  await app.selectPaneThread('main', 'hidden-thread')
  send('hidden-thread', event('hidden-thread', nextSeq('hidden-thread'), 'tool_call_started', { call: { id: 'tool-1' }, origin: { kind: 'root' } }))
  await app.selectPaneThread('main', null)
  emits = 0
  seenEvents.length = 0
  openEvents.length = 0

  const payload = 'hidden-'
  for (let i = 0; i < 3500; i++) send('hidden-thread', delta('hidden-thread', 'tool_call_output_delta', payload))
  const expected = payload.repeat(3500)

  expect(emits).toBe(0)
  expect(frame.callbacks.size).toBe(0)
  frame.tick()
  expect(emits).toBe(0)
  expect(seenEvents).toHaveLength(3500)
  expect(openEvents).toHaveLength(0)
  expect(toolBlock(app.getThreadOpen('hidden-thread')!).stream).toBe(expected)

  emits = 0
  await app.selectPaneThread('main', 'hidden-thread')
  expect(emits).toBeGreaterThan(0)
  expect(frame.callbacks.size).toBe(0)
  expect(toolBlock(app.getPaneState('main').open).stream).toBe(expected)
})

test('completion, approvals and failures flush a pending burst immediately', async () => {
  await app.selectPaneThread('main', 'live-thread')
  emits = 0
  send('live-thread', delta('live-thread', 'assistant_text_delta', 'first '))
  send('live-thread', delta('live-thread', 'assistant_text_delta', 'second '))
  expect(emits).toBe(0)
  expect(frame.callbacks.size).toBe(1)

  send('live-thread', event('live-thread', nextSeq('live-thread'), 'approval_requested', {
    thread_id: 'live-thread', approval: { id: 'approval-1', thread_id: 'live-thread' },
  }))
  expect(emits).toBe(1)
  expect(frame.callbacks.size).toBe(0)
  expect(app.getPaneState('main').open.pendingApprovals.map(item => item.id)).toEqual(['approval-1'])
  expect(assistantBlock(app.getPaneState('main').open).text).toBe('first second ')

  send('live-thread', event('live-thread', nextSeq('live-thread'), 'turn_failed', { error: 'failed' }))
  expect(emits).toBe(2)

  send('live-thread', event('live-thread', nextSeq('live-thread'), 'assistant_message_completed', { message_id: 'message-1', origin: { kind: 'root' }, text: 'first second ', thinking: null }))
  expect(emits).toBe(3)
  expect(assistantBlock(app.getPaneState('main').open).complete).toBe(true)
})

test('pane switches flush a pending burst immediately and drop the scheduled frame', async () => {
  await app.selectPaneThread('main', 'switch-thread')
  send('switch-thread', event('switch-thread', nextSeq('switch-thread'), 'tool_call_started', { call: { id: 'tool-1' }, origin: { kind: 'root' } }))
  emits = 0
  for (let i = 0; i < 50; i++) send('switch-thread', delta('switch-thread', 'tool_call_output_delta', 'x'))
  expect(emits).toBe(0)
  expect(frame.callbacks.size).toBe(1)
  const before = toolBlock(app.getPaneState('main').open).stream

  await app.selectPaneThread('main', null)
  expect(emits).toBe(1)
  expect(frame.callbacks.size).toBe(0)
  expect(toolBlock(app.getThreadOpen('switch-thread')!).stream).toBe(before)
})

test('stream deltas publish immediately when frame publication is disabled', async () => {
  const previous = process.env.KOKO_STREAM_EVENT_FRAME
  process.env.KOKO_STREAM_EVENT_FRAME = '0'
  try {
    await app.selectPaneThread('main', 'control-thread')
    emits = 0
    for (let i = 0; i < 10; i++) send('control-thread', delta('control-thread', 'assistant_text_delta', 'x'))
    expect(emits).toBe(10)
    expect(frame.callbacks.size).toBe(0)
    expect(assistantBlock(app.getPaneState('main').open).text).toBe('x'.repeat(10))
  } finally {
    if (previous === undefined) delete process.env.KOKO_STREAM_EVENT_FRAME
    else process.env.KOKO_STREAM_EVENT_FRAME = previous
  }
})

test('same thread id on two machines scopes state and open-event listeners by owner', async () => {
  const localOpen = { ...emptyThreadState(), loaded: true, lastSeq: 20 }
  const remoteOpen = { ...emptyThreadState(), loaded: true, lastSeq: 20 }
  app.createPane('side')
  app.setPane(app.DEFAULT_PANE, { selectedId: 'shared', machineId: undefined, open: localOpen })
  app.setPane('side', { selectedId: 'shared', machineId: 'm1' as MachineId, open: remoteOpen })
  app.focusPane(app.DEFAULT_PANE)
  emits = 0
  seenEvents.length = 0
  openEvents.length = 0

  const remoteDelta = event('shared', 21, 'tool_call_output_delta', { thread_id: 'shared', tool_call_id: 'tool-1', delta: 'remote' })
  const remoteNext = { ...remoteOpen, lastSeq: 21, blocks: [{ kind: 'tool', id: 'tool:tool-1', turnId: 't', at: AT, seq: 21, origin: { kind: 'root' }, call: { id: 'tool-1' }, stream: 'remote', output: null, isError: false, complete: false }] } as unknown as ThreadState
  app.applyThreadEvent('shared', 'm1' as MachineId, remoteNext, remoteDelta)
  expect(emits).toBe(0)
  expect(toolBlock(app.getPaneState('side').open).stream).toBe('remote')
  expect(app.getPaneState(app.DEFAULT_PANE).open).toBe(localOpen)
  expect(app.getState().open).toBe(localOpen)
  expect(seenEvents).toEqual([{ id: 'shared', seq: 21, machineId: 'm1' }])
  expect(openEvents).toEqual([])
  frame.tick()
  expect(emits).toBe(1)

  app.focusPane('side')
  expect(app.getState().selectedMachineId).toBe('m1')
  emits = 0
  const localDelta = event('shared', 22, 'assistant_text_delta', { thread_id: 'shared', message_id: 'm', origin: { kind: 'root' }, delta: 'local' })
  const localNext = { ...localOpen, lastSeq: 22 } as unknown as ThreadState
  app.applyThreadEvent('shared', undefined, localNext, localDelta)
  expect(app.getPaneState(app.DEFAULT_PANE).open.lastSeq).toBe(22)
  expect(toolBlock(app.getPaneState('side').open).stream).toBe('remote')
  expect(app.getState().open).toBe(remoteNext)
  expect(openEvents).toEqual([])
  frame.tick()
  expect(emits).toBe(1)

  const approval = event('shared', 23, 'approval_requested', { thread_id: 'shared', approval: { id: 'a' } })
  app.applyThreadEvent('shared', 'm1' as MachineId, { ...remoteOpen, lastSeq: 23 }, approval)
  expect(openEvents).toEqual([23])
  expect(emits).toBe(2)

  const finalRemote = { ...remoteOpen, lastSeq: 24 } as ThreadState
  app.setThreadOpen('shared', finalRemote, false, 'm1' as MachineId)
  expect(app.getPaneState('side').open).toBe(finalRemote)
  expect(app.getPaneState(app.DEFAULT_PANE).open).toBe(localNext)
})
