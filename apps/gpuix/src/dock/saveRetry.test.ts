// Reconnect save retry (#592) against a fake clock and a scripted save: only connection failures arm a retry,
// it fires once after the session settles, flapping never stacks, a conflict wins, and a retry that still
// cannot reach the machine waits for the next drop and return instead of looping.
import { describe, expect, test } from 'bun:test'
import { createSaveRetry, isConnectionError, type SaveRetryBufferState } from './saveRetry.ts'

interface FakeBuffer extends SaveRetryBufferState { text: string; base: string }

const offline = () => Object.assign(new Error('SatyaMas is offline. Try again when it reconnects.'), { name: 'OfflineError' })
const diskFull = () => Object.assign(new Error('No space left on device'), { data: { problem: { kind: 'internal', detail: 'ENOSPC', retryable: true } } })

function harness() {
  const buffers = new Map<string, FakeBuffer>()
  const saves: string[] = []
  let now = 0
  let nextHandle = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  let live = false
  // What the next save attempt does: 'ok' writes, 'offline' fails as a connection failure, 'disk' fails
  // for a non-connection reason, 'conflict' finds the file changed on disk.
  let outcome: 'ok' | 'offline' | 'disk' | 'conflict' = 'ok'
  const retry = createSaveRetry({
    buffer: (key) => buffers.get(key),
    save: async (key) => {
      saves.push(key)
      const buffer = buffers.get(key)!
      if (outcome === 'ok') { buffer.base = buffer.text; buffer.dirty = false; buffer.error = null; retry.stateChanged(key); return true }
      if (outcome === 'conflict') { buffer.conflict = { content: 'theirs', version: 'v2' }; buffer.error = null; retry.stateChanged(key); return false }
      buffer.error = outcome === 'offline' ? offline() : diskFull()
      retry.stateChanged(key) // the buffer sweep hears the failure before the save promise resolves
      return false
    },
    live: () => live,
    settleMs: () => 750,
    setTimer: (fn, ms) => { const handle = nextHandle++; pending.set(handle, { at: now + ms, fn }); return handle },
    clearTimer: (handle) => { pending.delete(handle as number) },
  })
  const tick = async (ms: number) => {
    now += ms
    for (const [handle, timer] of [...pending.entries()].sort((a, b) => a[1].at - b[1].at)) {
      if (timer.at <= now && pending.delete(handle)) { timer.fn(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
    }
  }
  const open = (key: string) => buffers.set(key, { text: 'edit', base: 'base', dirty: true, saving: false, conflict: null, gone: false, error: null })
  /** A save just failed with `error` while the machine was in its current liveness. */
  const fail = (key: string, error: Error) => { buffers.get(key)!.error = error; retry.stateChanged(key) }
  const setLive = (next: boolean) => { live = next; retry.connectionChanged() }
  return { retry, buffers, saves, tick, open, fail, setLive, setOutcome: (next: typeof outcome) => { outcome = next } }
}

describe('connection failure classification', () => {
  test('offline problems and connection errors count; permission and disk failures do not', () => {
    expect(isConnectionError(offline())).toBe(true)
    expect(isConnectionError(Object.assign(new Error('closed'), { name: 'ConnectionClosedError' }))).toBe(true)
    expect(isConnectionError(Object.assign(new Error('x'), { data: { problem: { kind: 'offline', detail: 'x', retryable: true } } }))).toBe(true)
    expect(isConnectionError(Object.assign(new Error('x'), { code: 'unreachable' }))).toBe(true)
    expect(isConnectionError(diskFull())).toBe(false)
    expect(isConnectionError(Object.assign(new Error('x'), { data: { problem: { kind: 'permission', detail: 'x', retryable: false } } }))).toBe(false)
    expect(isConnectionError(new Error('boom'))).toBe(false)
    expect(isConnectionError(null)).toBe(false)
  })
})

describe('reconnect save retry', () => {
  test('a connection-failed save retries by itself once the machine is back and settled', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    expect(h.retry.pending('a')).toBe(true)
    await h.tick(10_000)
    expect(h.saves).toEqual([]) // still away: nothing fires into the drop
    h.setLive(true)
    await h.tick(749)
    expect(h.saves).toEqual([]) // reconnected, but the session has not settled yet
    await h.tick(1)
    expect(h.saves).toEqual(['a'])
    expect(h.buffers.get('a')!.dirty).toBe(false)
    expect(h.buffers.get('a')!.error).toBeNull()
    expect(h.retry.pending('a')).toBe(false)
    await h.tick(10_000)
    expect(h.saves).toEqual(['a']) // exactly one retry
  })

  test('a failure that lands after the machine already reconnected still retries after the settle', async () => {
    const h = harness()
    h.setLive(true)
    h.open('a'); h.fail('a', offline())
    await h.tick(750)
    expect(h.saves).toEqual(['a'])
    expect(h.buffers.get('a')!.dirty).toBe(false)
  })

  test('a permission or disk failure never auto-retries on reconnect', async () => {
    const h = harness()
    h.open('a'); h.fail('a', diskFull())
    expect(h.retry.pending('a')).toBe(false)
    h.setLive(true)
    await h.tick(10_000)
    expect(h.saves).toEqual([])
    expect(h.buffers.get('a')!.error).not.toBeNull() // the notice and manual retry stay as they are
  })

  test('a file changed on disk while disconnected conflicts instead of being overwritten', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    h.setOutcome('conflict') // the retry's expected version no longer matches the disk
    h.setLive(true)
    await h.tick(750)
    expect(h.saves).toEqual(['a'])
    expect(h.buffers.get('a')!.conflict).not.toBeNull()
    expect(h.buffers.get('a')!.dirty).toBe(true) // edits kept for Reload / Overwrite
    expect(h.retry.pending('a')).toBe(false)
    await h.tick(10_000)
    expect(h.saves).toEqual(['a'])
  })

  test('a conflict that appears before reconnect drops the pending retry', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    h.buffers.get('a')!.conflict = { content: 'theirs', version: 'v2' }
    h.retry.stateChanged('a')
    expect(h.retry.pending('a')).toBe(false)
    h.setLive(true)
    await h.tick(10_000)
    expect(h.saves).toEqual([])
  })

  test('reconnect flapping does not stack retries; at most one pending retry per buffer', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    for (let flap = 0; flap < 5; flap++) {
      h.setLive(true)
      await h.tick(300) // never settles
      h.setLive(false)
      expect(h.retry.scheduled('a')).toBe(false)
      expect(h.retry.pending('a')).toBe(true)
    }
    expect(h.saves).toEqual([])
    h.setLive(true)
    await h.tick(750)
    expect(h.saves).toEqual(['a']) // one retry after all the flapping
    expect(h.buffers.get('a')!.dirty).toBe(false)
  })

  test('a retry that still cannot reach the machine waits for the next drop and return', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    h.setOutcome('offline') // the connection claims live, the save still cannot get through
    h.setLive(true)
    await h.tick(750)
    expect(h.saves).toEqual(['a'])
    await h.tick(10_000)
    expect(h.saves).toEqual(['a']) // no loop into a half-open connection
    expect(h.retry.pending('a')).toBe(true)
    h.setOutcome('ok')
    h.setLive(false)
    h.setLive(true)
    await h.tick(750)
    expect(h.saves).toEqual(['a', 'a'])
    expect(h.buffers.get('a')!.dirty).toBe(false)
  })

  test('a retry that fails for a non-connection reason stops there', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    h.setOutcome('disk')
    h.setLive(true)
    await h.tick(750)
    expect(h.saves).toEqual(['a'])
    expect(h.retry.pending('a')).toBe(false)
    h.setLive(false); h.setLive(true)
    await h.tick(10_000)
    expect(h.saves).toEqual(['a'])
  })

  test('saving by hand, discarding, or a newer non-connection failure cancels the pending retry', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    h.open('b'); h.fail('b', offline())
    h.open('c'); h.fail('c', offline())
    const a = h.buffers.get('a')!; a.dirty = false; a.error = null; h.retry.stateChanged('a')
    h.buffers.delete('b'); h.retry.stateChanged('b')
    h.fail('c', diskFull())
    expect(h.retry.pendingCount()).toBe(0)
    h.setLive(true)
    await h.tick(10_000)
    expect(h.saves).toEqual([])
  })

  test('the same failure episode swept repeatedly arms only one retry', async () => {
    const h = harness()
    h.open('a')
    const error = offline()
    h.fail('a', error); h.fail('a', error); h.fail('a', error)
    h.setLive(true); h.setLive(true)
    await h.tick(750)
    expect(h.saves).toEqual(['a'])
  })
})

describe('deleted file drops its held save', () => {
  test('going gone before reconnect drops the pending retry; its return does not resurrect it', async () => {
    const h = harness()
    h.open('a'); h.fail('a', offline())
    expect(h.retry.pending('a')).toBe(true)
    h.buffers.get('a')!.gone = true
    h.retry.stateChanged('a')
    expect(h.retry.pending('a')).toBe(false)
    h.setLive(true)
    await h.tick(10_000)
    expect(h.saves).toEqual([])
    // The file returns as a conflict for Overwrite / Reload, never a silent held write.
    const buffer = h.buffers.get('a')!
    buffer.gone = false; buffer.conflict = { content: 'theirs', version: 'v2' }
    h.retry.stateChanged('a')
    await h.tick(10_000)
    expect(h.saves).toEqual([])
    expect(h.retry.pending('a')).toBe(false)
  })

  test('going gone while the settle timer runs cancels the fire', async () => {
    const h = harness()
    h.setLive(true)
    h.open('a'); h.fail('a', offline())
    expect(h.retry.scheduled('a')).toBe(true)
    h.buffers.get('a')!.gone = true
    h.retry.stateChanged('a')
    expect(h.retry.scheduled('a')).toBe(false)
    await h.tick(10_000)
    expect(h.saves).toEqual([])
  })
})
