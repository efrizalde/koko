import { describe, expect, test } from 'bun:test'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { emptyThreadState, seedFromGet, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { EventsSubscribeParams, ThreadEvent, ThreadsGetResult } from '../../../../packages/koko-client/src/types.ts'
import { DRAIN_BATCH, keepRowIdentity, openThreadStream } from './openFlow.ts'

const AT = '2026-11-01T00:00:00Z'
const thread = (last_seq: number) => ({ id: 'th', title: 'T', status: 'idle', last_seq, project_id: 'p', updated_at: AT, provider: { kind: 'claude-code', instance: 'default' } })
const userEntry = (n: number, seq: number) => ({ role: 'user', id: `m${n}`, turn_id: `t${n}`, seq, at: AT, message: { parts: [{ type: 'text', text: `prompt ${n}` }] } })
function page(lastSeq: number, entries: number[], extra: Partial<ThreadsGetResult> = {}): ThreadsGetResult {
  return { thread: thread(lastSeq), transcript: entries.map((seq, i) => userEntry(i, seq)), pending_approvals: [], next_before_seq: null, ...extra } as unknown as ThreadsGetResult
}
/** A user prompt event at `seq`: each adds one row. */
const prompt = (seq: number): ThreadEvent => ({ seq, thread_id: 'th', turn_id: `e${seq}`, at: AT, kind: 'turn_started', message_id: `e${seq}`, message: { parts: [{ type: 'text', text: `live ${seq}` }] } }) as unknown as ThreadEvent

type Sub = { params: EventsSubscribeParams; handler: (e: ThreadEvent) => void; onSubscribed?: (head: number, replay: { resumed: boolean; supported: boolean }) => void; onReady?: (head: number, resumed: boolean) => void; onSnapshot?: (s: ThreadsGetResult, head: number) => void; stopped: boolean; paused?: boolean }
/** A client whose answers the test releases by hand, in the order it wants. */
function fakeClient() {
  const log: string[] = []
  const subs: Sub[] = []
  const calls: { method: string; params: any; resolve: (v: unknown) => void; reject: (e: unknown) => void }[] = []
  const client = {
    call(method: string, params: unknown) {
      log.push(method)
      return new Promise((resolve, reject) => calls.push({ method, params, resolve, reject }))
    },
    subscribeEvents(params: EventsSubscribeParams, handler: Sub['handler'], onSubscribed?: Sub['onSubscribed'], onReady?: Sub['onReady'], onSnapshot?: Sub['onSnapshot']) {
      log.push(`subscribe${params.after_seq !== undefined ? `@${params.after_seq}` : ''}${params.gap_snapshot ? '+gap' : ''}`)
      const sub: Sub = { params, handler, ...(onSubscribed ? { onSubscribed } : {}), ...(onReady ? { onReady } : {}), ...(onSnapshot ? { onSnapshot } : {}), stopped: false }
      subs.push(sub)
      return { unsubscribe: () => { sub.stopped = true }, setPaused: (paused: boolean) => { sub.paused = paused }, lastSeq: undefined }
    },
  }
  return { client: client as unknown as KokoClient, log, subs, calls, answer: (method: string, value: unknown) => { const i = calls.findIndex(c => c.method === method); calls.splice(i, 1)[0]!.resolve(value) } }
}
function harness(initial: ThreadState = emptyThreadState()) {
  let state = initial
  const sources: string[] = []
  return { get: () => state, set: (next: ThreadState, source: string) => { state = next; sources.push(source) }, sources, state: () => state }
}
const flush = () => new Promise(resolve => setTimeout(resolve, 0))
const texts = (state: ThreadState) => state.blocks.map(b => b.id)

describe('opening a thread in one round trip', () => {
  test('subscribe and threads.get go out together; buffered events at or below the page are dropped', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th' }, h)
    expect(f.log).toEqual(['subscribe', 'threads.get'])
    expect(f.calls[0]!.params.page_budget).toEqual({ turns: 10, max_rows: 500, max_bytes: 1024 * 1024 })
    expect(f.calls[0]!.params.transcript_limit).toBe(120)
    f.subs[0]!.onSubscribed!(10, { resumed: false, supported: true })
    // Live events arrive before the page: one already in it (seq 11), one after it (13).
    f.subs[0]!.handler(prompt(11)); f.subs[0]!.handler(prompt(13))
    expect(h.sources).toEqual([])
    f.answer('threads.get', page(12, [5, 11], { as_of_seq: 12 }))
    await flush()
    f.subs[0]!.onReady!(10, false)
    await stream.live
    expect(h.sources).toEqual(['daemon', 'event'])
    expect(h.state().lastSeq).toBe(13)
    expect(h.state().blocks.filter(b => b.kind === 'user').length).toBe(3)
    expect(f.log).not.toContain('events.range')
    f.subs[0]!.handler(prompt(13)) // a duplicate after the page changes nothing
    expect(h.sources).toEqual(['daemon', 'event'])
  })

  test('a page older than the subscription start reads the gap with events.range first', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th' }, h)
    f.subs[0]!.onSubscribed!(20, { resumed: false, supported: false })
    f.subs[0]!.handler(prompt(21))
    f.answer('threads.get', page(12, [5], { as_of_seq: 15 }))
    await flush()
    expect(f.log.at(-1)).toBe('events.range')
    expect(f.calls[0]!.params).toMatchObject({ thread_id: 'th', after_seq: 12 })
    f.answer('events.range', { events: [prompt(14), prompt(18)], has_more: false })
    await stream.live
    expect(h.state().blocks.map(b => b.seq)).toEqual([5, 14, 18, 21])
  })

  test('a daemon without as_of_seq gets the same gap read, and the client learns it', async () => {
    const f = fakeClient(), h = harness()
    let learned: boolean | undefined
    const stream = openThreadStream(f.client, { threadId: 'th' }, { ...h, learned: v => { learned = v } })
    f.subs[0]!.onSubscribed!(9, { resumed: false, supported: false })
    f.answer('threads.get', page(9, [5]))
    await flush()
    expect(learned).toBe(false)
    f.answer('events.range', { events: [], has_more: false })
    await stream.live
    expect(h.sources).toEqual(['daemon'])
  })

  test('a daemon known to be old keeps the old order: page, then subscribe after it', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th', capable: false }, h)
    expect(f.log).toEqual(['threads.get'])
    f.answer('threads.get', page(12, [5]))
    await flush()
    expect(f.log).toEqual(['threads.get', 'subscribe@12'])
    f.subs[0]!.onSubscribed!(12, { resumed: true, supported: false })
    await stream.live
    expect(h.sources).toEqual(['daemon'])
  })

  test('the page is drawn (ready) before the subscription is acknowledged; events wait for it', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th' }, h)
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    await stream.ready
    expect(h.sources).toEqual(['daemon'])
    f.subs[0]!.handler(prompt(14))
    expect(h.sources).toEqual(['daemon'])
    f.subs[0]!.onSubscribed!(12, { resumed: false, supported: false })
    await stream.live
    expect(h.sources).toEqual(['daemon', 'event'])
  })

  test('stopping releases whoever awaits the open and applies nothing more', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th' }, h)
    stream.stop()
    await stream.ready; await stream.live
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    await flush()
    expect(h.sources).toEqual([])
    expect(f.subs[0]!.stopped).toBe(true)
  })

  test('pausing forwards to the subscription, so a hidden thread reads nothing on reconnect', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th' }, h)
    stream.setPaused(true)
    expect(f.subs[0]!.paused).toBe(true)
    stream.setPaused(false)
    expect(f.subs[0]!.paused).toBe(false)
    stream.stop()
  })

  test('a failed page rejects ready', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th' }, h)
    f.calls[0]!.reject(new Error('gone'))
    await expect(stream.ready).rejects.toThrow('gone')
  })
})

describe('opening from a cached copy', () => {
  const cachedState = () => ({ ...seedFromGet(page(12, [5, 11]) as ThreadsGetResult), loaded: true })

  test('draws the copy first and resumes from its cursor with a gap snapshot, without threads.get', async () => {
    const f = fakeClient(), h = harness()
    const cached = cachedState()
    const stream = openThreadStream(f.client, { threadId: 'th', cached: { lastSeq: 12, data: cached }, capable: true }, h)
    expect(h.sources).toEqual(['cache'])
    expect(f.log).toEqual(['subscribe@12+gap'])
    expect(f.subs[0]!.params.gap_snapshot).toMatchObject({ thread_id: 'th', page_budget: { turns: 10 } })
    f.subs[0]!.onSubscribed!(15, { resumed: true, supported: true })
    f.subs[0]!.handler(prompt(14)) // the replay
    f.subs[0]!.onReady!(15, true)
    await stream.live
    expect(h.state().blocks.map(b => b.seq)).toEqual([5, 11, 14])
    expect(f.log).toEqual(['subscribe@12+gap'])
  })

  test('a gap snapshot replaces the copy and keeps unchanged rows as the same objects', async () => {
    const f = fakeClient(), h = harness()
    const cached = cachedState()
    openThreadStream(f.client, { threadId: 'th', cached: { lastSeq: 12, data: cached }, capable: true }, h)
    const shown = h.state().blocks
    f.subs[0]!.onSnapshot!(page(400, [5, 11, 300]), 400)
    expect(h.sources).toEqual(['cache', 'snapshot'])
    expect(h.state().blocks.length).toBe(3)
    expect(h.state().blocks[0]).toBe(shown[0]!)
    expect(h.state().blocks[1]).toBe(shown[1]!)
    expect(h.state().lastSeq).toBe(400)
    f.subs[0]!.handler(prompt(399)) // covered by the snapshot
    f.subs[0]!.handler(prompt(401))
    expect(h.state().blocks.map(b => b.seq)).toEqual([5, 11, 300, 401])
  })

  test('with an unknown daemon the copy shows while the page loads, then the page replaces it in place', async () => {
    const f = fakeClient(), h = harness()
    const cached = cachedState()
    const stream = openThreadStream(f.client, { threadId: 'th', cached: { lastSeq: 12, data: cached } }, h)
    expect(h.sources).toEqual(['cache'])
    expect(f.log).toEqual(['subscribe', 'threads.get'])
    const shown = h.state().blocks
    f.subs[0]!.onSubscribed!(13, { resumed: false, supported: false })
    f.answer('threads.get', page(13, [5, 11, 13], { as_of_seq: 13 }))
    await stream.live
    expect(h.state().blocks[0]).toBe(shown[0]!)
    expect(texts(h.state())).toEqual(['m0', 'm1', 'm2'])
  })
})

describe('draining a large buffered burst', () => {
  const BURST = 3500
  const FIRST = 13
  const LAST = FIRST + BURST - 1
  const openBurst = (f: { client: KokoClient; subs: Sub[] }, onFold?: (folded: number) => void) => {
    let state = emptyThreadState()
    const folded: number[] = []
    const stream = openThreadStream(f.client, { threadId: 'th' }, {
      get: () => state,
      set: (next, source, event) => {
        state = next
        if (source === 'event' && event) {
          onFold?.(folded.length)
          folded.push(event.seq)
        }
      },
    })
    f.subs[0]!.onSubscribed!(12, { resumed: false, supported: true })
    f.subs[0]!.onReady!(12, false)
    for (let seq = FIRST; seq <= LAST; seq++) f.subs[0]!.handler(prompt(seq))
    return { stream, folded, state: () => state }
  }

  test('drains 3500 events in bounded turns and lets a macrotask run', async () => {
    const f = fakeClient()
    const { stream, folded, state } = openBurst(f)
    const { promise: probe, resolve: probeDone } = Promise.withResolvers<number>()
    setTimeout(() => probeDone(folded.length), 0)
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    let readyAt = -1, liveAt = -1
    void stream.ready.then(() => { readyAt = folded.length })
    void stream.live.then(() => { liveAt = folded.length })
    const atProbe = await probe
    await stream.live
    expect(stream.fresh).toBe(true)
    expect(readyAt).toBe(0)
    expect(liveAt).toBe(BURST)
    expect(atProbe).toBeGreaterThan(0)
    expect(atProbe).toBeLessThanOrEqual(DRAIN_BATCH)
    expect(folded).toEqual(Array.from({ length: BURST }, (_, i) => FIRST + i))
    expect(state().lastSeq).toBe(LAST)
  })

  test('gap pages yield before live events and never advance past a missing row', async () => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th' }, h)
    const sub = f.subs[0]!
    sub.onSubscribed!(500, { resumed: false, supported: true })
    sub.onReady!(500, false)
    sub.handler(prompt(501))
    f.answer('threads.get', page(0, [], { as_of_seq: 0 }))
    await stream.ready
    await flush()
    const probe = flush().then(() => h.state().lastSeq)
    f.answer('events.range', { events: Array.from({ length: 500 }, (_, i) => prompt(i + 1)), has_more: false })
    const atProbe = await probe
    expect(atProbe).toBeGreaterThan(0)
    expect(atProbe).toBeLessThanOrEqual(DRAIN_BATCH)
    sub.handler(prompt(502))
    await stream.live
    expect(texts(h.state())).toEqual(Array.from({ length: 502 }, (_, i) => 'e' + (i + 1)))
  })

  test('a small buffered batch still folds in the open pass without a timer turn', async () => {
    const f = fakeClient()
    let state = emptyThreadState()
    const folded: number[] = []
    const stream = openThreadStream(f.client, { threadId: 'th' }, {
      get: () => state,
      set: (next, source, event) => {
        state = next
        if (source === 'event' && event) folded.push(event.seq)
      },
    })
    f.subs[0]!.onSubscribed!(12, { resumed: false, supported: true })
    f.subs[0]!.onReady!(12, false)
    for (let seq = FIRST; seq < FIRST + 20; seq++) f.subs[0]!.handler(prompt(seq))
    const { promise: probe, resolve: probeDone } = Promise.withResolvers<number>()
    setTimeout(() => probeDone(folded.length), 0)
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    await stream.live
    expect(await probe).toBe(20)
    expect(folded).toEqual(Array.from({ length: 20 }, (_, i) => FIRST + i))
  })

  test('repeated arrivals while a burst yields let timers run and fold once in order', async () => {
    const f = fakeClient()
    const { stream, folded, state } = openBurst(f)
    const EXTRA = 5
    const seenAtPump: number[] = []
    const { promise: arrivals, resolve: arrivalsDone } = Promise.withResolvers<void>()
    let tick = 0
    const pump = () => {
      const before = folded.length
      f.subs[0]!.handler(prompt(LAST + 1 + tick))
      if (tick === 0) {
        f.subs[0]!.handler(prompt(FIRST))
        f.subs[0]!.handler(prompt(LAST - 100))
      }
      if (folded.length !== before) throw new Error('arrival folded synchronously while backlog drained')
      seenAtPump.push(before)
      if (++tick < EXTRA) setTimeout(pump, 0)
      else arrivalsDone()
    }
    setTimeout(pump, 0)
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    await Promise.all([stream.live, arrivals])
    expect(seenAtPump.length).toBe(EXTRA)
    expect(seenAtPump[0]).toBeGreaterThan(0)
    expect(seenAtPump[0]).toBeLessThan(BURST)
    expect(seenAtPump.at(-1)!).toBeGreaterThan(seenAtPump[0]!)
    expect(seenAtPump.at(-1)!).toBeLessThan(BURST)
    expect(folded).toEqual([
      ...Array.from({ length: BURST }, (_, i) => FIRST + i),
      ...Array.from({ length: EXTRA }, (_, i) => LAST + 1 + i),
    ])
    expect(state().lastSeq).toBe(LAST + EXTRA)
  })

  test('stopping while a burst yields cancels the rest and settles the open', async () => {
    const f = fakeClient()
    const { stream, folded } = openBurst(f)
    let atStop = -1, afterTurn = -1
    const { promise: cancelled, resolve: cancelledDone } = Promise.withResolvers<void>()
    setTimeout(() => {
      atStop = folded.length
      stream.stop()
      setTimeout(() => { afterTurn = folded.length; cancelledDone() }, 0)
    }, 0)
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    await Promise.all([stream.ready, stream.live, cancelled])
    expect(stream.fresh).toBe(true)
    expect(atStop).toBeGreaterThan(0)
    expect(atStop).toBeLessThan(BURST)
    expect(afterTurn).toBe(atStop)
    expect(f.subs[0]!.stopped).toBe(true)
    f.subs[0]!.handler(prompt(4000))
    expect(folded.length).toBe(atStop)
  })

  test('stopping inside a fold ends the burst at once', async () => {
    const f = fakeClient()
    let stop: (() => void) | undefined
    const { stream, folded } = openBurst(f, count => { if (count === 100) stop?.() })
    stop = stream.stop
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    await Promise.all([stream.ready, stream.live])
    expect(folded.length).toBeGreaterThan(100)
    expect(folded.length).toBeLessThanOrEqual(DRAIN_BATCH)
    expect(folded).toEqual(Array.from({ length: folded.length }, (_, i) => FIRST + i))
    expect(f.subs[0]!.stopped).toBe(true)
  })

  test('an error while draining rejects live, unsubscribes, and stops further folds', async () => {
    const f = fakeClient()
    const { stream, folded } = openBurst(f, count => { if (count === 300) throw new Error('fold failed') })
    f.answer('threads.get', page(12, [5], { as_of_seq: 12 }))
    await expect(stream.live).rejects.toThrow('fold failed')
    expect(f.subs[0]!.stopped).toBe(true)
    expect(folded.length).toBe(300)
    const { promise: tick, resolve: tickDone } = Promise.withResolvers<void>()
    setTimeout(tickDone, 0)
    await tick
    expect(folded.length).toBe(300)
    f.subs[0]!.handler(prompt(4000))
    expect(folded.length).toBe(300)
  })
})

test('keepRowIdentity reuses equal rows only', () => {
  const a = seedFromGet(page(3, [1, 2]))
  const b = seedFromGet(page(3, [1, 2]))
  const kept = keepRowIdentity(a, b)
  expect(kept.blocks[0]).toBe(a.blocks[0]!)
  const changed = seedFromGet({ ...page(3, [1]), transcript: [{ ...userEntry(0, 1), message: { parts: [{ type: 'text', text: 'edited' }] } }] } as unknown as ThreadsGetResult)
  expect(keepRowIdentity(a, changed).blocks[0]).not.toBe(a.blocks[0]!)
})

describe('a cold restore verifies its cached copy against the startup index', () => {
  const cachedState = () => ({ ...seedFromGet(page(12, [5, 11]) as ThreadsGetResult), loaded: true })
  const row = (extra: Record<string, unknown> = {}) => ({ ...thread(12), ...extra }) as never
  const open = (index: Promise<never>, boundMs = 1000) => {
    const f = fakeClient(), h = harness()
    const stream = openThreadStream(f.client, { threadId: 'th', cached: { lastSeq: 12, data: cachedState() }, startupIndex: { index, boundMs } }, h)
    return { f, h, stream }
  }

  test('an unchanged idle row resumes from the cached cursor without a page request, cache visible while waiting', async () => {
    let release!: (value: never) => void
    const index = new Promise<never>(resolve => { release = resolve })
    const { f, h, stream } = open(index)
    expect(h.sources).toEqual(['cache'])
    expect(f.log).toEqual([])
    release({ capable: true, threads: [row()] } as never)
    await flush()
    expect(f.log).toEqual(['subscribe@12+gap'])
    f.subs[0]!.onSubscribed!(12, { resumed: true, supported: true })
    f.subs[0]!.onReady!(12, true)
    await stream.live
    expect(f.log).not.toContain('threads.get')
  })

  test.each([
    ['changed metadata at the same cursor', { capable: true, threads: [row({ updated_at: '2026-11-02T00:00:00Z' })] }],
    ['a changed cursor', { capable: true, threads: [row({ last_seq: 13 })] }],
    ['a changed status', { capable: true, threads: [row({ status: 'failed' })] }],
    ['an omitted row', { capable: true, threads: [] }],
    ['a daemon without list cursors', { capable: false, threads: [row()] }],
    ['an unverifiable index', null],
  ])('%s falls back to the page fetch', async (_name, snapshot) => {
    const { f, h } = open(Promise.resolve(snapshot as never))
    expect(h.sources).toEqual(['cache'])
    await flush()
    expect(f.log).toContain('threads.get')
    expect(f.log).not.toContain('subscribe@12+gap')
  })

  test('a stalled index falls back to the page within the bound', async () => {
    const { f, h } = open(new Promise<never>(() => {}), 10)
    expect(h.sources).toEqual(['cache'])
    expect(f.log).toEqual([])
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(f.log).toContain('threads.get')
  })

  test('cancelling during the index wait opens nothing more', async () => {
    let release!: (value: never) => void
    const { f, stream } = open(new Promise<never>(resolve => { release = resolve }))
    stream.stop()
    await stream.ready; await stream.live
    release({ capable: true, threads: [row()] } as never)
    await flush()
    expect(f.log).toEqual([])
  })

  test('a warm restore (no index registered) fetches its page at once, in parallel with the index', () => {
    const f = fakeClient(), h = harness()
    openThreadStream(f.client, { threadId: 'th', cached: { lastSeq: 12, data: cachedState() } }, h)
    expect(h.sources).toEqual(['cache'])
    expect(f.log).toEqual(['subscribe', 'threads.get'])
  })

  test('a cache miss opens at once even on a cold start', () => {
    const f = fakeClient(), h = harness()
    openThreadStream(f.client, { threadId: 'th', startupIndex: { index: new Promise<never>(() => {}) } }, h)
    expect(f.log).toEqual(['subscribe', 'threads.get'])
  })
})
