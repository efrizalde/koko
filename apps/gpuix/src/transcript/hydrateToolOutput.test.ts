import { expect, test } from 'bun:test'
import { ToolOutputHydrator, type HydrateToolBlock } from './hydrateToolOutput.ts'
import { emptyThreadState, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadId, ThreadsToolOutputResult } from '../../../../packages/koko-client/src/types.ts'

const tick = async (n = 10) => { for (let i = 0; i < n; i++) await Promise.resolve() }

function tool(id: string, seq: number, extra: Partial<HydrateToolBlock> = {}): HydrateToolBlock {
  return {
    kind: 'tool', id: `tool:${id}`, turnId: 'turn', at: 'now', seq, origin: { kind: 'root' },
    call: { id, name: 'bash', input: {} }, stream: '', output: null,
    outputOmitted: true, streamOmitted: false, isError: false, complete: true, ...extra,
  }
}

function thread(blocks: HydrateToolBlock[], lastSeq = 100): ThreadState {
  return { ...emptyThreadState(), loaded: true, lastSeq, blocks }
}

function harness() {
  const opens = new Map<ThreadId, ThreadState>()
  const sessions = new Map<ThreadId, object>()
  const fetches: { threadId: ThreadId; block: HydrateToolBlock; throughSeq: number; includeStream: boolean; done: ReturnType<typeof Promise.withResolvers<ThreadsToolOutputResult>> }[] = []
  const published: { threadId: ThreadId; open: ThreadState }[] = []
  const errors: unknown[] = []
  let env = {}
  let frame: (() => void) | undefined
  let frames = 0
  const hydrator = new ToolOutputHydrator({
    open: id => opens.get(id),
    session: id => sessions.get(id),
    environment: () => env,
    setOpen: (threadId, open) => { opens.set(threadId, open); published.push({ threadId, open }) },
    fetch: (threadId, block, throughSeq, includeStream) => {
      const done = Promise.withResolvers<ThreadsToolOutputResult>()
      fetches.push({ threadId, block, throughSeq, includeStream, done })
      return done.promise
    },
    report: error => { errors.push(error) },
    scheduleFrame: run => { frames++; frame = run; return () => { if (frame === run) frame = undefined } },
  })
  return {
    hydrator, opens, sessions, fetches, published, errors,
    setEnv(next: object) { env = next },
    frames: () => frames,
    pendingFrame: () => frame,
    flushFrame() { const run = frame; frame = undefined; expect(run).toBeDefined(); run!() },
    open(id: ThreadId, blocks: HydrateToolBlock[], lastSeq = 100, session = {}) {
      sessions.set(id, session)
      opens.set(id, thread(blocks, lastSeq))
      return session
    },
  }
}

test('restoring a saved stream preserves a newer failure before the frame commits', async () => {
  const h = harness()
  const block = tool('c', 1, { outputOmitted: false, streamOmitted: true })
  h.open('t', [block])
  const pending = h.hydrator.hydrate('t', block)
  await tick()
  h.fetches[0]!.done.resolve({ output: 'old', stream: 'saved', is_error: false })
  await tick()
  h.opens.set('t', thread([{ ...block, output: 'failed', isError: true }], 101))
  h.flushFrame()
  await pending
  expect(h.opens.get('t')!.blocks[0]).toMatchObject({ output: 'failed', isError: true, stream: 'saved' })
})

test('caps saved-output reads at four and advances as they finish', async () => {
  const h = harness()
  const blocks = Array.from({ length: 6 }, (_, i) => tool(`c${i}`, i + 1))
  h.open('t1', blocks)
  const pending = blocks.map(block => h.hydrator.hydrate('t1', block))
  await tick()
  expect(h.fetches.length).toBe(4)
  expect(h.fetches.map(f => f.block.call.id)).toEqual(['c5', 'c4', 'c3', 'c2'])
  expect(h.published.length).toBe(0)
  h.fetches[0]!.done.resolve({ output: '5', is_error: false })
  await tick()
  expect(h.fetches.length).toBe(5)
  expect(h.pendingFrame()).toBeDefined()
  // Nothing publishes until the single batched frame.
  expect(h.published.length).toBe(0)
  h.flushFrame()
  const open = h.opens.get('t1')!
  expect((open.blocks[5] as HydrateToolBlock).output).toBe('5')
  expect((open.blocks[5] as HydrateToolBlock).outputOmitted).toBe(false)
  for (const i of [1, 2, 3, 4]) h.fetches[i]!.done.resolve({ output: String(i), is_error: false })
  await tick()
  expect(h.pendingFrame()).toBeDefined()
  h.flushFrame()
  expect(h.published.length).toBe(2)
  // The newly freed slot started the sixth block; one more frame finishes it.
  expect(h.fetches.length).toBe(6)
  h.fetches[5]!.done.resolve({ output: '0', is_error: false })
  await tick()
  h.flushFrame()
  expect(h.published.length).toBe(3)
  await Promise.all(pending)
  expect(h.opens.get('t1')!.blocks.every(b => b.kind === 'tool' && !b.outputOmitted)).toBe(true)
})

test('deduplicates per thread and block, including upgrades to stream hydration', async () => {
  const h = harness()
  const block = tool('c1', 4, { streamOmitted: true })
  h.open('t1', [block])
  // A second demand for the same block joins the one read; a later caller
  // that also needs the stream upgrades that read before it reaches the daemon.
  const first = h.hydrator.hydrate('t1', { ...block, streamOmitted: false })
  const second = h.hydrator.hydrate('t1', { ...block, streamOmitted: false })
  const stream = h.hydrator.hydrate('t1', { ...block, streamOmitted: true })
  expect(second).toBe(first)
  expect(stream).toBe(first)
  await tick()
  expect(h.fetches.length).toBe(1)
  const call = h.fetches[0]!
  expect(call.includeStream).toBe(true)
  expect(call.throughSeq).toBe(100)
  // Same call id/seq in another thread is a distinct read.
  h.open('t2', [block])
  const other = h.hydrator.hydrate('t2', block)
  await tick()
  expect(h.fetches.length).toBe(2)
  call.done.resolve({ output: { ok: 1 }, stream: 'live output', is_error: false })
  h.fetches[1]!.done.resolve({ output: 'other', is_error: false })
  await tick()
  h.flushFrame()
  await Promise.all([first, other])
  const one = h.opens.get('t1')!.blocks[0] as HydrateToolBlock
  expect(one.output).toEqual({ ok: 1 })
  expect(one.stream).toBe('live output')
  expect(one.outputOmitted).toBe(false)
  expect(one.streamOmitted).toBe(false)
  expect((h.opens.get('t2')!.blocks[0] as HydrateToolBlock).output).toBe('other')
})

test('batches completions into one publication per affected thread', async () => {
  const controls = Array.from({ length: 4 }, () => Promise.withResolvers<ThreadsToolOutputResult>())
  const opens = new Map<ThreadId, ThreadState>(), sessions = new Map<ThreadId, object>(), published: { threadId: ThreadId; open: ThreadState }[] = []
  const env = {}
  let frame: (() => void) | undefined
  let frames = 0
  const local = new ToolOutputHydrator({
    open: id => opens.get(id),
    session: id => sessions.get(id),
    environment: () => env,
    setOpen: (threadId, open) => { opens.set(threadId, open); published.push({ threadId, open }) },
    fetch: (_, block) => controls[Number(block.call.id.slice(1))]!.promise,
    report: () => {},
    scheduleFrame: run => { frames++; frame = run; return () => { if (frame === run) frame = undefined } },
  })
  const a1 = tool('c0', 1), a2 = tool('c1', 2), b1 = tool('c2', 3), b2 = tool('c3', 4), untouched = thread([tool('c9', 5)])
  for (const [id, blocks] of [['ta', [a1, a2]], ['tb', [b1, b2]], ['tc', [untouched.blocks[0] as HydrateToolBlock]]] as const) {
    sessions.set(id, {})
    opens.set(id, thread([...blocks]))
  }
  const untouchedBefore = opens.get('tc')
  const pending = [a1, a2].map(b => local.hydrate('ta', b)).concat([b1, b2].map(b => local.hydrate('tb', b)))
  await tick()
  expect(controls.length).toBe(4)
  // Resolve in mixed order across threads.
  controls[3]!.resolve({ output: 'b2', is_error: false })
  controls[1]!.resolve({ output: 'a2', is_error: false })
  controls[0]!.resolve({ output: 'a1', is_error: false })
  controls[2]!.resolve({ output: 'b1', is_error: false })
  await tick()
  expect(published.length).toBe(0)
  expect(frames).toBe(1)
  frame!()
  expect(published.map(p => p.threadId).sort()).toEqual(['ta', 'tb'])
  const ta = published.find(p => p.threadId === 'ta')!.open
  const tb = published.find(p => p.threadId === 'tb')!.open
  expect(ta.lastSeq).toBe(100)
  expect(ta.blocks.map(b => (b as HydrateToolBlock).output)).toEqual(['a1', 'a2'])
  expect(tb.blocks.map(b => (b as HydrateToolBlock).output)).toEqual(['b1', 'b2'])
  // The untouched thread keeps its exact state object.
  expect(published.some(p => p.threadId === 'tc')).toBe(false)
  expect(opens.get('tc')).toBe(untouchedBefore)
  await Promise.all(pending)
})

test('preserves fresh streaming state, replacement and eviction on concurrent updates', async () => {
  const h = harness()
  const first = tool('c1', 1)
  const second = tool('c2', 2)
  const session = h.open('t1', [first, second])
  const p1 = h.hydrator.hydrate('t1', first)
  const p2 = h.hydrator.hydrate('t1', second)
  await tick()
  expect(h.fetches.length).toBe(2)
  // While in flight: block 1 receives fresh output and a live stream; block 2 is replaced by a fresh session.
  h.opens.set('t1', thread([
    { ...first, output: 'newer canonical', stream: 'fresh stream', outputOmitted: false },
    { ...second, stream: 'fresh stream 2' },
  ], 200))
  // Session replaced before results land: stale completion must be dropped, then retried explicitly later.
  h.sessions.set('t1', {})
  h.fetches[0]!.done.resolve({ output: 'stale', is_error: false })
  h.fetches[1]!.done.resolve({ output: 'stale2', is_error: false })
  await tick()
  expect(h.published.length).toBe(0)
  expect((h.opens.get('t1')!.blocks[0] as HydrateToolBlock).output).toBe('newer canonical')
  await Promise.all([p1, p2])
  // Fresh session: a new read applies to the latest block and keeps its live stream.
  const p3 = h.hydrator.hydrate('t1', h.opens.get('t1')!.blocks[1] as HydrateToolBlock)
  await tick()
  expect(h.fetches.length).toBe(3)
  expect(h.fetches[2]!.done).not.toBe(h.fetches[1]!.done)
  h.fetches[2]!.done.resolve({ output: 'restored', is_error: false })
  await tick()
  h.flushFrame()
  await p3
  const refreshed = h.opens.get('t1')!.blocks[1] as HydrateToolBlock
  expect(refreshed.output).toBe('restored')
  expect(refreshed.stream).toBe('fresh stream 2')
  expect(refreshed.outputOmitted).toBe(false)
})

test('reports failures once, allows retries, and ignores a stale environment', async () => {
  const h = harness()
  const block = tool('c1', 1)
  h.open('t1', [block])
  const failed = h.hydrator.hydrate('t1', block)
  await tick()
  const boom = new Error('daemon gone')
  h.fetches[0]!.done.reject(boom)
  await failed
  expect(h.errors).toEqual([boom])
  const retried = h.hydrator.hydrate('t1', block)
  await tick()
  expect(h.fetches.length).toBe(2)
  h.fetches[1]!.done.resolve({ output: 'ok', is_error: false })
  await tick()
  h.flushFrame()
  await retried
  expect((h.opens.get('t1')!.blocks[0] as HydrateToolBlock).output).toBe('ok')
  // Environment switch while a read is pending drops the completion without a toast.
  const second = tool('c2', 2)
  h.opens.set('t1', thread([tool('c1', 1), second]))
  h.sessions.set('t1', {})
  const pending = h.hydrator.hydrate('t1', second)
  await tick()
  expect(h.fetches.length).toBe(3)
  h.setEnv({})
  h.fetches[2]!.done.resolve({ output: 'discarded', is_error: false })
  await tick()
  await pending
  expect(h.errors).toEqual([boom])
  expect(h.published.length).toBe(1)
})

test('keeps a fresher in-flight stream and applies output to the latest block', async () => {
  const h = harness()
  const session = h.open('t1', [tool('c1', 1, { stream: 'partial' })])
  const pending = h.hydrator.hydrate('t1', tool('c1', 1, { streamOmitted: false }))
  await tick()
  const call = h.fetches[0]!
  expect(call.includeStream).toBe(false)
  // A stream delta lands while the saved result is being read.
  const fresh = tool('c1', 1, { stream: 'partial plus live delta', streamOmitted: false })
  h.opens.set('t1', thread([fresh], 150))
  h.sessions.set('t1', session)
  call.done.resolve({ output: 'saved output', is_error: true })
  await tick()
  h.flushFrame()
  await pending
  const updated = h.opens.get('t1')!.blocks[0] as HydrateToolBlock
  expect(updated.output).toBe('saved output')
  expect(updated.outputOmitted).toBe(false)
  expect(updated.isError).toBe(true)
  expect(updated.stream).toBe('partial plus live delta')
  expect(updated.streamOmitted).toBe(false)
})

test('a completion is applied when its thread is selected again, never to the visible one', async () => {
  const h = harness()
  const block = tool('c1', 1)
  h.open('ta', [block])
  h.open('tb', [tool('b1', 2)])
  const pending = h.hydrator.hydrate('ta', block)
  await tick()
  const call = h.fetches[0]!
  // Switch to tb: ta is no longer the open transcript read by the scheduler.
  const savedA = h.opens.get('ta')!
  h.opens.delete('ta')
  call.done.resolve({ output: 'A saved', is_error: false })
  await tick()
  h.flushFrame()
  await pending
  // Nothing leaked into tb, and ta's state was not published while hidden.
  expect(h.published.length).toBe(0)
  expect((h.opens.get('tb')!.blocks[0] as HydrateToolBlock).output).toBeNull()
  expect(h.opens.get('tb')!.blocks[0] as HydrateToolBlock).toBeTruthy()
  expect((savedA.blocks[0] as HydrateToolBlock).output).toBeNull()
  // Reopening ta (same session) with the block still omitted requests a fresh read.
  const session = h.sessions.get('ta')!
  h.open('ta', [block], 100, session)
  const again = h.hydrator.hydrate('ta', block)
  await tick()
  expect(h.fetches.length).toBe(2)
  h.fetches[1]!.done.resolve({ output: 'A saved', is_error: false })
  await tick()
  h.flushFrame()
  await again
  expect((h.opens.get('ta')!.blocks[0] as HydrateToolBlock).output).toBe('A saved')
})

test('separates threads and never writes into another open transcript', async () => {
  const h = harness()
  const block = tool('same-id', 5)
  const sessionA = h.open('ta', [block])
  const sessionB = h.open('tb', [block])
  h.sessions.set('tb', { different: sessionA })
  const a = h.hydrator.hydrate('ta', block)
  const b = h.hydrator.hydrate('tb', block)
  await tick()
  expect(h.fetches.length).toBe(2)
  expect(h.fetches[0]!.threadId).toBe('tb')
  expect(h.fetches[1]!.threadId).toBe('ta')
  h.fetches[0]!.done.resolve({ output: 'B output', is_error: false })
  h.fetches[1]!.done.resolve({ output: 'A output', is_error: false })
  await tick()
  h.flushFrame()
  await Promise.all([a, b])
  expect((h.opens.get('ta')!.blocks[0] as HydrateToolBlock).output).toBe('A output')
  expect((h.opens.get('tb')!.blocks[0] as HydrateToolBlock).output).toBe('B output')
  expect(h.published.length).toBe(2)
  expect(h.sessions.get('tb')).toEqual({ different: sessionA })
})

test('a quiet read that fails reports nothing and is not retried on remount', async () => {
  const h = harness()
  const block = tool('delegate-1', 1)
  h.open('t1', [block])
  const pending = h.hydrator.hydrate('t1', block, { quiet: true })
  await tick()
  expect(h.fetches.length).toBe(1)
  h.fetches[0]!.done.reject(new Error('offline'))
  await pending
  expect(h.errors).toEqual([])
  // The row remounts with the result still omitted: once per call, no second fetch, still no error.
  await h.hydrator.hydrate('t1', block, { quiet: true })
  await tick()
  expect(h.fetches.length).toBe(1)
  expect(h.errors).toEqual([])
  // A reader who opens the result still gets a fresh read.
  const opened = h.hydrator.hydrate('t1', block)
  await tick()
  expect(h.fetches.length).toBe(2)
  h.fetches[1]!.done.resolve({ output: 'saved', is_error: false })
  await tick()
  h.flushFrame()
  await opened
  expect((h.opens.get('t1')!.blocks[0] as HydrateToolBlock).output).toBe('saved')
})
