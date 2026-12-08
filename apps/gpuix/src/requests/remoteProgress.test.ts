// A sign-in card of another machine's thread (#372): its progress, refreshes and button presses go to that machine, not to
// the daemon of the computer the app runs on.
import { afterEach, describe, expect, test } from 'bun:test'
import type { RequestProgress } from '../../../../packages/koko-client/src/types.ts'
import { actOnRequest, followThreadProgress, forgetProgress, getRequestProgress, setProgressClients } from './progress.ts'

type Handler = (params: unknown) => void

/** A connection to one machine: records calls and lets the test push notifications and status changes. */
function fakeClient(name: string, items: RequestProgress[] = []) {
  const notifications = new Map<string, Set<Handler>>()
  const statuses = new Set<(status: string) => void>()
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
    push(method: string, params: unknown) { for (const handler of notifications.get(method) ?? []) handler(params) },
    reconnect() { for (const handler of statuses) handler('open') },
    listening: (method: string) => notifications.get(method)?.size ?? 0,
  }
}

const progress = (over: Partial<RequestProgress>): RequestProgress => ({
  approval_id: 'card-1', thread_id: 'remote-thread', kind: 'login', phase: 'asking', updated_at: '2026-11-29T00:00:00Z', ...over,
})

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => { setProgressClients(null); forgetProgress('card-1') })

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
