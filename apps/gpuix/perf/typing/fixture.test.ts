import { expect, test } from 'bun:test'
import { actionFixture } from '../../src/pulls/verify.fixture.ts'

type SubscriptionResult = { subscription_id: string; head_seq: number; replay_ready: boolean }
type EventNotification = {
  subscription_id: string
  additional_subscription_ids?: string[]
  event: { seq: number; kind?: string; thread_id?: string; delta?: string }
}
type RawFrame = {
  id?: number
  result?: unknown
  error?: { message?: string }
  method?: string
  params?: unknown
}
type Waiter = { predicate: (frame: RawFrame) => boolean; resolve: (frame: RawFrame) => void }

const deltaPayload = { kind: 'tool_call_output_delta', turn_id: 'turn-1', tool_call_id: 'call-1', delta: 'chunk' }

class FixtureClient {
  private readonly ws: WebSocket
  private readonly queue: RawFrame[] = []
  private readonly waiters: Waiter[] = []
  private nextId = 100

  constructor(url: string) {
    this.ws = new WebSocket(url)
    this.ws.addEventListener('message', event => {
      const frame = JSON.parse(String(event.data)) as RawFrame
      const at = this.waiters.findIndex(waiter => waiter.predicate(frame))
      if (at >= 0) this.waiters.splice(at, 1)[0]!.resolve(frame)
      else this.queue.push(frame)
    })
  }

  async open() {
    if (this.ws.readyState === WebSocket.OPEN) return
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    this.ws.addEventListener('open', () => resolve(), { once: true })
    this.ws.addEventListener('error', () => reject(Error('Fixture WebSocket failed to open')), { once: true })
    await promise
  }

  async close() {
    if (this.ws.readyState === WebSocket.CLOSED) return
    const { promise, resolve } = Promise.withResolvers<void>()
    this.ws.addEventListener('close', () => resolve(), { once: true })
    this.ws.close()
    await promise
  }

  private take(predicate: (frame: RawFrame) => boolean): Promise<RawFrame> {
    const at = this.queue.findIndex(predicate)
    if (at >= 0) return Promise.resolve(this.queue.splice(at, 1)[0]!)
    const { promise, resolve } = Promise.withResolvers<RawFrame>()
    this.waiters.push({ predicate, resolve })
    return promise
  }

  async rpc(id: number, method: string, params: Record<string, unknown>): Promise<unknown> {
    this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    const frame = await this.take(value => value.id === id && (value.result !== undefined || value.error !== undefined))
    if (frame.error) throw Error(`${method} failed: ${frame.error.message ?? 'unknown error'}`)
    return frame.result
  }

  async subscribe(id: number, params: Record<string, unknown>): Promise<SubscriptionResult> {
    const raw = await this.rpc(id, 'events.subscribe', params)
    if (typeof raw !== 'object' || raw === null) throw Error(`events.subscribe returned ${JSON.stringify(raw)}`)
    const result = raw as { subscription_id?: unknown; head_seq?: unknown; replay_ready?: unknown }
    if (typeof result.subscription_id !== 'string' || typeof result.head_seq !== 'number') throw Error(`events.subscribe returned ${JSON.stringify(raw)}`)
    await this.take(frame => frame.method === 'events.ready' && (frame.params as { subscription_id?: unknown } | undefined)?.subscription_id === result.subscription_id)
    return { subscription_id: result.subscription_id, head_seq: result.head_seq, replay_ready: result.replay_ready === true }
  }

  async takeEvents(count: number, what: string): Promise<EventNotification[]> {
    const frames: EventNotification[] = []
    while (frames.length < count) {
      const frame = await this.take(value => value.method === 'event')
      if (typeof frame.params !== 'object' || frame.params === null) throw Error(`Malformed event notification for ${what}: ${JSON.stringify(frame)}`)
      frames.push(frame.params as unknown as EventNotification)
    }
    return frames
  }

  /** A round trip after an emission flushes every earlier frame in socket order, proving nothing else was queued. */
  async expectNoQueuedEvents(what: string) {
    await this.rpc(this.nextId++, 'ping', {})
    const extra = this.queue.filter(frame => frame.method === 'event')
    if (extra.length) throw Error(`Unexpected event for ${what}: ${JSON.stringify(extra)}`)
  }
}

async function connected(options: { liveRouting?: boolean; workers?: number }) {
  const fixture = actionFixture(options)
  const client = new FixtureClient(fixture.env.KOKO_URL)
  await client.open()
  return {
    fixture,
    client,
    close: async () => {
      await client.close()
      fixture.close()
    },
  }
}

test('default fixture keeps its original single-thread delivery', async () => {
  const { fixture, client, close } = await connected({})
  try {
    const linked = await client.subscribe(1, { thread_id: fixture.threadId, include_tool_output: false })
    await client.subscribe(2, { thread_id: 'other-thread', include_tool_output: false })
    expect(fixture.subscriptions().map(item => item.id)).toEqual([linked.subscription_id])
    fixture.resetLiveStats()
    fixture.stream('hello')
    const frames = await client.takeEvents(1, 'legacy stream event')
    expect(frames[0]!.subscription_id).toBe(linked.subscription_id)
    expect(frames[0]!.event.kind).toBe('assistant_text_delta')
    expect(frames[0]!.event.delta).toBe('hello')
    expect(frames[0]!.additional_subscription_ids).toBeUndefined()
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 1, deliveries: 1, grouped: 0, sendFailures: 0, droppedNoSubscriber: 0 })
    await client.expectNoQueuedEvents('legacy single-thread delivery')
  } finally {
    await close()
  }
})

test('live routing filters threads and groups only opted-in matching deltas', async () => {
  const { fixture, client, close } = await connected({ liveRouting: true, workers: 2 })
  try {
    const global = await client.subscribe(1, { include_tool_output: false, shared_live_tool_output_deltas: true })
    const thread = await client.subscribe(2, { thread_id: fixture.threadId, include_tool_output: false, shared_live_tool_output_deltas: true })
    const threadVerbose = await client.subscribe(3, { thread_id: fixture.threadId, include_tool_output: true, shared_live_tool_output_deltas: true })
    const legacy = await client.subscribe(4, { thread_id: fixture.threadId, include_tool_output: false })
    const other = await client.subscribe(5, { thread_id: 'other-thread', include_tool_output: false, shared_live_tool_output_deltas: true })
    expect(fixture.subscriptions()).toEqual([
      { id: global.subscription_id, threadId: undefined, includeToolOutput: false, sharedLiveToolOutputDeltas: true },
      { id: thread.subscription_id, threadId: fixture.threadId, includeToolOutput: false, sharedLiveToolOutputDeltas: true },
      { id: threadVerbose.subscription_id, threadId: fixture.threadId, includeToolOutput: true, sharedLiveToolOutputDeltas: true },
      { id: legacy.subscription_id, threadId: fixture.threadId, includeToolOutput: false, sharedLiveToolOutputDeltas: false },
      { id: other.subscription_id, threadId: 'other-thread', includeToolOutput: false, sharedLiveToolOutputDeltas: true },
    ])

    fixture.resetLiveStats()
    const firstSeq = fixture.emitEvent(fixture.threadId, deltaPayload)
    const deltas = await client.takeEvents(3, 'grouped linked-thread delta')
    const grouped = deltas.filter(frame => (frame.additional_subscription_ids?.length ?? 0) > 0)
    expect(grouped).toHaveLength(1)
    expect([grouped[0]!.subscription_id, ...grouped[0]!.additional_subscription_ids!].sort()).toEqual([global.subscription_id, thread.subscription_id].sort())
    expect(grouped[0]!.event).toMatchObject({ seq: firstSeq, kind: 'tool_call_output_delta', thread_id: fixture.threadId, delta: 'chunk' })
    const singles = deltas.filter(frame => frame !== grouped[0])
    expect(singles.map(frame => frame.subscription_id).sort()).toEqual([threadVerbose.subscription_id, legacy.subscription_id].sort())
    expect(singles.every(frame => !Object.hasOwn(frame, 'additional_subscription_ids'))).toBe(true)
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 3, deliveries: 4, grouped: 1, sendFailures: 0, droppedNoSubscriber: 0 })
    await client.expectNoQueuedEvents('linked delta delivery')

    fixture.resetLiveStats()
    const textSeq = fixture.emitEvent(fixture.threadId, { kind: 'assistant_text_delta', message_id: 'm1', origin: { kind: 'root' }, delta: 'hi' })
    const textFrames = await client.takeEvents(4, 'un-grouped text delta')
    expect(textFrames.map(frame => frame.subscription_id).sort()).toEqual([
      global.subscription_id,
      thread.subscription_id,
      threadVerbose.subscription_id,
      legacy.subscription_id,
    ].sort())
    expect(textFrames.every(frame => frame.event.seq === textSeq && !Object.hasOwn(frame, 'additional_subscription_ids'))).toBe(true)
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 4, deliveries: 4, grouped: 0, sendFailures: 0, droppedNoSubscriber: 0 })
    await client.expectNoQueuedEvents('text delta delivery')

    fixture.resetLiveStats()
    const otherSeq = fixture.emitEvent('other-thread', deltaPayload)
    const otherFrames = await client.takeEvents(1, 'other-thread delta')
    expect(otherFrames[0]!.event.seq).toBe(otherSeq)
    expect([otherFrames[0]!.subscription_id, ...(otherFrames[0]!.additional_subscription_ids ?? [])].sort()).toEqual([global.subscription_id, other.subscription_id].sort())
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 1, deliveries: 2, grouped: 1, sendFailures: 0, droppedNoSubscriber: 0 })
    await client.expectNoQueuedEvents('other-thread delta delivery')

    await client.rpc(6, 'events.unsubscribe', { subscription_id: legacy.subscription_id })
    expect(fixture.subscriptions().some(item => item.id === legacy.subscription_id)).toBe(false)
    fixture.resetLiveStats()
    fixture.emitEvent(fixture.threadId, deltaPayload)
    const remaining = await client.takeEvents(2, 'post-unsubscribe delta')
    const remainingGrouped = remaining.filter(frame => (frame.additional_subscription_ids?.length ?? 0) > 0)
    expect(remainingGrouped).toHaveLength(1)
    expect([remainingGrouped[0]!.subscription_id, ...remainingGrouped[0]!.additional_subscription_ids!].sort()).toEqual([global.subscription_id, thread.subscription_id].sort())
    const remainingSingles = remaining.filter(frame => frame !== remainingGrouped[0])
    expect(remainingSingles).toHaveLength(1)
    expect(remainingSingles[0]!.subscription_id).toBe(threadVerbose.subscription_id)
    expect(Object.hasOwn(remainingSingles[0]!, 'additional_subscription_ids')).toBe(false)
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 2, deliveries: 3, grouped: 1, sendFailures: 0, droppedNoSubscriber: 0 })
    await client.expectNoQueuedEvents('post-unsubscribe delta delivery')
  } finally {
    await close()
  }
})

test('live routing scopes threads, reports head_seq, and drops events without a target', async () => {
  const { fixture, client, close } = await connected({ liveRouting: true, workers: 1 })
  try {
    const before = fixture.emitEvent('unwatched-thread', deltaPayload)
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 0, deliveries: 0, grouped: 0, sendFailures: 0, droppedNoSubscriber: 1 })
    await client.expectNoQueuedEvents('pre-subscribe event')

    const thread = await client.subscribe(1, { thread_id: fixture.threadId, include_tool_output: false, shared_live_tool_output_deltas: true })
    expect(thread.head_seq).toBe(before)
    fixture.resetLiveStats()
    const linkedSeq = fixture.emitEvent(fixture.threadId, deltaPayload)
    const linkedFrames = await client.takeEvents(1, 'linked thread delta')
    expect(linkedFrames[0]!.subscription_id).toBe(thread.subscription_id)
    expect(linkedFrames[0]!.event.seq).toBe(linkedSeq)
    expect(Object.hasOwn(linkedFrames[0]!, 'additional_subscription_ids')).toBe(false)
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 1, deliveries: 1, grouped: 0, sendFailures: 0, droppedNoSubscriber: 0 })

    fixture.resetLiveStats()
    const droppedSeq = fixture.emitEvent('other-thread', deltaPayload)
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 0, deliveries: 0, grouped: 0, sendFailures: 0, droppedNoSubscriber: 1 })
    await client.expectNoQueuedEvents('unrelated-thread delta')

    const global = await client.subscribe(2, { include_tool_output: false, shared_live_tool_output_deltas: true })
    expect(global.head_seq).toBe(droppedSeq)
    fixture.resetLiveStats()
    const nextSeq = fixture.emitEvent('other-thread', deltaPayload)
    expect(nextSeq).toBe(droppedSeq + 1)
    const frames = await client.takeEvents(1, 'global subscription on other thread')
    expect(frames[0]!.subscription_id).toBe(global.subscription_id)
    expect(frames[0]!.event.seq).toBe(nextSeq)
    expect(Object.hasOwn(frames[0]!, 'additional_subscription_ids')).toBe(false)
    expect(fixture.liveStats()).toEqual({ emitted: 1, notifications: 1, deliveries: 1, grouped: 0, sendFailures: 0, droppedNoSubscriber: 0 })
  } finally {
    await close()
  }
})
