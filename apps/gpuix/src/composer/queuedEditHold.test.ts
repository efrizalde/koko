import { describe, expect, test } from 'bun:test'
import { QueuedEditHolds, type QueuedEditHoldCalls } from './queuedEditHold.ts'

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function fakeCalls() {
  const locks: string[] = []
  const unlocks: string[] = []
  let lockFails = 0
  let unlockFails = 0
  const calls: QueuedEditHoldCalls = {
    lock: async (threadId, id, sessionId) => {
      locks.push(`${threadId}:${id}:${sessionId}`)
      if (lockFails > 0) {
        lockFails--
        throw new Error('offline')
      }
      return { queue_version: 'v1' }
    },
    unlock: async (receipt) => {
      unlocks.push(`${receipt.thread_id}:${receipt.id}:${receipt.session_id}:${receipt.queue_version}`)
      if (unlockFails > 0) {
        unlockFails--
        throw new Error('offline')
      }
      return { released: true }
    },
  }
  return {
    calls,
    locks,
    unlocks,
    failLocks: (n: number) => { lockFails = n },
    failUnlocks: (n: number) => { unlockFails = n },
  }
}

describe('queued edit hold', () => {
  test('acquiring holds the row and releasing unlocks the confirmed receipt', async () => {
    const fake = fakeCalls()
    const holds = new QueuedEditHolds(fake.calls, 10_000, 5, () => 'session-1')
    await holds.acquire('thread-1', 'q1', 'fp1')
    expect(holds.has('thread-1', 'q1')).toBe(true)
    // Returning to the same edit renews the same session at once.
    await holds.acquire('thread-1', 'q1', 'fp1')
    expect(fake.locks).toEqual(['thread-1:q1:session-1', 'thread-1:q1:session-1'])
    holds.release('thread-1', 'q1')
    await sleep(0)
    expect(fake.unlocks).toEqual(['thread-1:q1:session-1:v1'])
    expect(holds.has('thread-1', 'q1')).toBe(false)
  })

  test('the hold renews while the edit stays open, across composer unmounts', async () => {
    const fake = fakeCalls()
    const holds = new QueuedEditHolds(fake.calls, 5, 5, () => 'session-1')
    await holds.acquire('thread-1', 'q1')
    await sleep(18)
    expect(fake.locks.length).toBeGreaterThan(1)
    expect(fake.locks.every((lock) => lock === 'thread-1:q1:session-1')).toBe(true)
    holds.releaseAll()
  })

  test('a failed first lock rejects, then a wanted hold retries until it lands', async () => {
    const fake = fakeCalls()
    fake.failLocks(1)
    const holds = new QueuedEditHolds(fake.calls, 10_000, 5, () => 'session-1')
    await expect(holds.acquire('thread-1', 'q1')).rejects.toThrow('offline')
    // A restored edit keeps wanting the hold; the retry takes it.
    await sleep(15)
    expect(holds.has('thread-1', 'q1')).toBe(true)
    holds.release('thread-1', 'q1')
    await sleep(0)
    expect(fake.unlocks).toEqual(['thread-1:q1:session-1:v1'])
  })

  test('giving up after a failed lock cancels the retry, so no hold leaks', async () => {
    const fake = fakeCalls()
    fake.failLocks(10)
    const holds = new QueuedEditHolds(fake.calls, 10_000, 5, () => 'session-1')
    await expect(holds.acquire('thread-1', 'q1')).rejects.toThrow('offline')
    holds.release('thread-1', 'q1')
    await sleep(15)
    expect(fake.locks).toEqual(['thread-1:q1:session-1'])
    expect(fake.unlocks).toEqual([])
  })

  test('releasing while the lock is landing unlocks as soon as it confirms', async () => {
    let confirm!: (value: { queue_version: string }) => void
    const unlocks: string[] = []
    const holds = new QueuedEditHolds({
      lock: () => new Promise((resolve) => { confirm = resolve }),
      unlock: async (receipt) => { unlocks.push(receipt.queue_version) },
    }, 10_000, 5, () => 'session-1')
    const acquiring = holds.acquire('thread-1', 'q1')
    holds.release('thread-1', 'q1')
    confirm({ queue_version: 'v9' })
    await acquiring
    await sleep(0)
    expect(unlocks).toEqual(['v9'])
  })

  test('an unlock that cannot land is resent unlock-only until the daemon answers', async () => {
    const fake = fakeCalls()
    fake.failUnlocks(1)
    const holds = new QueuedEditHolds(fake.calls, 10_000, 5, () => 'session-1')
    await holds.acquire('thread-1', 'q1')
    holds.release('thread-1', 'q1')
    await sleep(20)
    expect(fake.unlocks).toEqual(['thread-1:q1:session-1:v1', 'thread-1:q1:session-1:v1'])
    expect(fake.locks).toEqual(['thread-1:q1:session-1'])
  })

  test('a row changed elsewhere ends the hold; the same row does not', async () => {
    const fake = fakeCalls()
    const holds = new QueuedEditHolds(fake.calls, 10_000, 5, () => 'session-1')
    await holds.acquire('thread-1', 'q1', 'fp1')
    holds.noteRowChanged('thread-1', 'q1', 'fp1')
    expect(holds.has('thread-1', 'q1')).toBe(true)
    holds.noteRowChanged('thread-1', 'q1', 'fp2')
    expect(holds.has('thread-1', 'q1')).toBe(false)
    await sleep(0)
    expect(fake.unlocks).toEqual(['thread-1:q1:session-1:v1'])
  })

  test('archiving a thread releases only its holds', async () => {
    const fake = fakeCalls()
    let session = 0
    const holds = new QueuedEditHolds(fake.calls, 10_000, 5, () => `session-${++session}`)
    await holds.acquire('thread-1', 'q1')
    await holds.acquire('thread-2', 'q2')
    holds.releaseThread('thread-1')
    expect(holds.has('thread-1', 'q1')).toBe(false)
    expect(holds.has('thread-2', 'q2')).toBe(true)
    holds.releaseAll()
    await sleep(0)
    expect(fake.unlocks.length).toBe(2)
  })
})
