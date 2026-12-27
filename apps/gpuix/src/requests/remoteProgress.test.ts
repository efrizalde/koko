// A sign-in card of another machine's thread (#372): its progress, refreshes and button presses go to that machine, not to
// the daemon of the computer the app runs on.
import { afterEach, describe, expect, test } from 'bun:test'
import type { RequestProgress } from '../../../../packages/koko-client/src/types.ts'
import { armDeadlineSpoken, deadlineHead, deadlineSpokenEntries, offerDeadlineSpoken, resetDeadlineSpoken } from './deadlineSpoken.ts'
import { actOnRequest, followDeadlineProgress, followThreadProgress, forgetProgress, getRequestProgress, setProgressClients } from './progress.ts'

type Handler = (params: unknown) => void

/** A connection to one machine: records calls and lets the test push notifications and status changes. */
function fakeClient(name: string, items: RequestProgress[] = []) {
  const notifications = new Map<string, Set<Handler>>()
  const statuses = new Set<(status: string) => void>()
  const eventHandlers = new Set<Handler>()
  const calls: { method: string; params: unknown }[] = []
  return {
    name,
    status: 'open',
    calls,
    items,
    call: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'requests.progress') return { items }
      return {}
    },
    onNotification(method: string, handler: Handler) {
      const set = notifications.get(method) ?? new Set()
      set.add(handler)
      notifications.set(method, set)
      return () => { set.delete(handler) }
    },
    onStatus(handler: (status: string) => void) { statuses.add(handler); return () => { statuses.delete(handler) } },
    subscribeEvents(_params: unknown, handler: Handler) { eventHandlers.add(handler); return { unsubscribe: () => { eventHandlers.delete(handler) } } },
    emitEvent(event: unknown) { for (const handler of eventHandlers) handler(event) },
    eventListening: () => eventHandlers.size,
    push(method: string, params: unknown) { for (const handler of notifications.get(method) ?? []) handler(params) },
    reconnect() { for (const handler of statuses) handler('open') },
    listening: (method: string) => notifications.get(method)?.size ?? 0,
  }
}

const progress = (over: Partial<RequestProgress>): RequestProgress => ({
  approval_id: 'card-1', thread_id: 'remote-thread', kind: 'login', phase: 'asking', updated_at: '2026-11-29T00:00:00Z', ...over,
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => { setProgressClients(null); forgetProgress('card-1'); forgetProgress('deadline-1'); forgetProgress('deadline-2'); forgetProgress('deadline-3'); resetDeadlineSpoken() })

describe('a sign-in card of another machine', () => {
  test('follows that machine while mounted, reads it again on reconnect, and stops on unmount', async () => {
    const fedora = fakeClient('fedora', [progress({})])
    setProgressClients((threadId) => (threadId === 'remote-thread' ? fedora : null) as never)
    const stop = followThreadProgress('remote-thread')
    await settle()
    expect(fedora.calls).toContainEqual({ method: 'requests.progress', params: { thread_id: 'remote-thread' } })
    expect(getRequestProgress('card-1')?.phase).toBe('asking')

    fedora.push('requests.progress', progress({ phase: 'waiting', method: 'browser', url: 'https://dash.cloudflare.com/oauth2/auth', updated_at: '2026-11-29T00:00:01Z' }))
    expect(getRequestProgress('card-1')?.phase).toBe('waiting')
    // Another thread's card on the same machine is not this card's business.
    fedora.push('requests.progress', progress({ approval_id: 'card-2', thread_id: 'elsewhere' }))
    expect(getRequestProgress('card-2')).toBeNull()

    fedora.items.splice(0, 1, progress({ phase: 'failed', error: 'x', updated_at: '2026-11-29T00:00:02Z' }))
    fedora.reconnect()
    await settle()
    expect(getRequestProgress('card-1')?.phase).toBe('failed')

    stop()
    expect(fedora.listening('requests.progress')).toBe(0)
  })

  test('presses go to the machine that owns the thread, and the card reads its progress again', async () => {
    const mac = fakeClient('mac'), fedora = fakeClient('fedora', [progress({ phase: 'waiting', method: 'browser', updated_at: '2026-11-29T00:00:03Z' })])
    setProgressClients((threadId) => (threadId === 'remote-thread' ? fedora : mac) as never)
    await actOnRequest('card-1', 'browser', undefined, 'remote-thread')
    await settle()
    expect(mac.calls).toEqual([])
    expect(fedora.calls[0]).toEqual({ method: 'requests.act', params: { approval_id: 'card-1', action: 'browser' } })
    expect(fedora.calls[1]?.method).toBe('requests.progress')
    expect(getRequestProgress('card-1')?.phase).toBe('waiting')
  })
})

describe('a question deadline of another machine', () => {
  const deadline = (over: Partial<RequestProgress>): RequestProgress => progress({
    approval_id: 'deadline-1', kind: 'question', phase: 'asking',
    ends_at: new Date(Date.now() + 40).toISOString(), ...over,
  })

  test('shell follow survives the card leaving: pause, resume, and a manual answer stop the wrong expiry', async () => {
    const fedora = fakeClient('fedora', [deadline({})])
    setProgressClients((threadId) => (threadId === 'remote-thread' ? fedora : null) as never)
    offerDeadlineSpoken('deadline-1', { phase: 'running', chosen: 'Fast', time: '0:01', remainingMs: 1000 })
    followDeadlineProgress('remote-thread', 'deadline-1')
    await settle()
    // The card and pane leave here. Nothing stops the shell follow.
    expect(fedora.listening('requests.progress')).toBe(1)
    expect(fedora.eventListening()).toBe(1)

    fedora.push('requests.progress', deadline({ phase: 'paused', ends_at: null, remaining_ms: 30_000, updated_at: '2026-11-29T00:00:01Z' }))
    expect(deadlineHead('deadline-1')?.text).toBe('Paused while you choose. 0:30 left.')
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(deadlineHead('deadline-1')?.text).toBe('Paused while you choose. 0:30 left.')

    fedora.push('requests.progress', deadline({ updated_at: '2026-11-29T00:00:02Z' }))
    expect(deadlineHead('deadline-1')?.text).toContain('Going with “Fast”')
    // Answered by hand on that machine before the rearmed expiry.
    fedora.emitEvent({ kind: 'approval_resolved', thread_id: 'remote-thread', approval_id: 'deadline-1', decision: { decision: 'submit', response: { answers: {} } } })
    expect(deadlineHead('deadline-1')).toBeNull()
    expect(getRequestProgress('deadline-1')).toBeNull()
    expect(fedora.listening('requests.progress')).toBe(0)
    expect(fedora.eventListening()).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(deadlineHead('deadline-1')).toBeNull()
  })

  test('a machine away at mount is followed when the card retries live', async () => {
    const fedora = fakeClient('fedora', [deadline({})])
    let away = true
    setProgressClients((threadId) => (threadId === 'remote-thread' && !away ? fedora : null) as never)
    followDeadlineProgress('remote-thread', 'deadline-1')
    expect(fedora.listening('requests.progress')).toBe(0)
    away = false
    followDeadlineProgress('remote-thread', 'deadline-1')
    await settle()
    expect(fedora.listening('requests.progress')).toBe(1)
    expect(getRequestProgress('deadline-1')?.phase).toBe('asking')
    fedora.emitEvent({ kind: 'approval_resolved', thread_id: 'remote-thread', approval_id: 'deadline-1', decision: { decision: 'deny' } })
    expect(fedora.listening('requests.progress')).toBe(0)
  })

  test('hold after the card leaves cancels expiry, and an auto answer speaks expiry once', async () => {
    const fedora = fakeClient('fedora', [deadline({ approval_id: 'deadline-2' })])
    setProgressClients((threadId) => (threadId === 'remote-thread' ? fedora : null) as never)
    offerDeadlineSpoken('deadline-2', { phase: 'running', chosen: 'Fast', time: '0:01', remainingMs: 1000 })
    followDeadlineProgress('remote-thread', 'deadline-2')
    await settle()
    fedora.push('requests.progress', deadline({ approval_id: 'deadline-2', phase: 'held', ends_at: null, updated_at: '2026-11-29T00:00:01Z' }))
    expect(deadlineHead('deadline-2')?.text).toBe('Koko waits for your answer.')
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(deadlineHead('deadline-2')?.text).toBe('Koko waits for your answer.')
    fedora.emitEvent({ kind: 'approval_resolved', thread_id: 'remote-thread', approval_id: 'deadline-2', decision: { decision: 'submit', response: { auto: {} } } })
    expect(deadlineHead('deadline-2')?.text).toBe('Time is up. Going with “Fast”.')
    expect(fedora.listening('requests.progress')).toBe(0)
    expect(fedora.eventListening()).toBe(0)
  })
})

describe('a deadline resolved before its first follow', () => {
  test('resolved while away speaks no false expiry and releases the armed entry and follow', async () => {
    const fedora = fakeClient('fedora', [])
    let away = true
    setProgressClients((threadId) => (threadId === 'remote-thread' && !away ? fedora : null) as never)
    offerDeadlineSpoken('deadline-3', { phase: 'running', chosen: 'Fast', time: '0:01', remainingMs: 1000 })
    armDeadlineSpoken('deadline-3', { chosen: 'Fast', endsAt: Date.now() + 40 })
    expect(followDeadlineProgress('remote-thread', 'deadline-3')).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(deadlineHead('deadline-3')?.text).toContain('Going with “Fast”')
    expect(deadlineSpokenEntries().get('deadline-3')?.armedEndsAt).toBeNull()
    // It resolved by hand on that machine while away. The first follow
    // reads a progress list without it, twice, and settles it silently.
    away = false
    expect(followDeadlineProgress('remote-thread', 'deadline-3')).toBe(false)
    await settle()
    expect(fedora.listening('requests.progress')).toBe(1)
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(deadlineHead('deadline-3')).toBeNull()
    expect(deadlineSpokenEntries().get('deadline-3')?.settled).toBe(true)
    expect(deadlineSpokenEntries().get('deadline-3')?.armedEndsAt).toBeNull()
    expect(fedora.listening('requests.progress')).toBe(0)
    expect(fedora.eventListening()).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(deadlineHead('deadline-3')).toBeNull()
  })

  test('a first sighting already paused or held speaks the current state', async () => {
    const fedora = fakeClient('fedora', [progress({
      approval_id: 'deadline-3', kind: 'question', phase: 'paused', ends_at: null, remaining_ms: 30_000,
    })])
    setProgressClients((threadId) => (threadId === 'remote-thread' ? fedora : null) as never)
    followDeadlineProgress('remote-thread', 'deadline-3')
    await settle()
    expect(deadlineHead('deadline-3')?.text).toBe('Paused while you choose. 0:30 left.')
    fedora.push('requests.progress', progress({
      approval_id: 'deadline-3', kind: 'question', phase: 'held', ends_at: null, remaining_ms: null,
      updated_at: '2026-11-29T00:00:01Z',
    }))
    expect(deadlineHead('deadline-3')?.text).toBe('Koko waits for your answer.')
    fedora.emitEvent({ kind: 'approval_resolved', thread_id: 'remote-thread', approval_id: 'deadline-3', decision: { decision: 'deny' } })
    expect(deadlineHead('deadline-3')).toBeNull()
    expect(fedora.listening('requests.progress')).toBe(0)
  })
})
