import { expect, test } from 'bun:test'
import { FAILED_ATTENTION_TTL_MS, type AttentionSignals } from '../../../../packages/koko-client/src/threadAttention.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { startAttentionClock } from './attentionClock.ts'

const FAILED_AT = Date.parse('2026-12-11T08:00:00.000Z')
const EXPIRES = FAILED_AT + FAILED_ATTENTION_TTL_MS

const failed = (id: string, failedAt = FAILED_AT): Thread =>
  ({
    id,
    project_id: 'project-1',
    title: id,
    provider: { kind: 'claude-code', instance: 'claude-1' },
    permission_mode: 'supervised',
    status: 'failed',
    cwd: '/tmp/project',
    pinned: false,
    created_at: '2026-12-11T07:00:00.000Z',
    updated_at: new Date(failedAt).toISOString(),
    last_seq: 10,
  }) as Thread

function harness(startAt: number) {
  let clock = startAt
  let attentionNow = startAt
  let threads: Thread[] = []
  let signals: AttentionSignals = {}
  const timers = new Map<number, { fn: () => void; at: number }>()
  let nextTimer = 1
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach((fn) => fn())
  const stop = startAttentionClock({
    now: () => clock,
    read: () => ({ threads, signals, attentionNow }),
    advance: (at) => {
      attentionNow = at
      notify()
    },
    onChange: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    setTimer: (fn, ms) => {
      const id = nextTimer++
      timers.set(id, { fn, at: clock + ms })
      return id
    },
    clearTimer: (id) => timers.delete(id as number),
  })
  return {
    stop,
    get attentionNow() {
      return attentionNow
    },
    setThreads(next: Thread[], nextSignals: AttentionSignals = {}) {
      threads = next
      signals = nextSignals
      notify()
    },
    pendingTimers: () => [...timers.values()].map((t) => t.at),
    /** Move the wall clock without firing timers, as machine sleep does. */
    jump(to: number) {
      clock = to
    },
    /** Move the wall clock and fire every timer that came due, in order. */
    tick(to: number) {
      clock = to
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= clock).sort((a, b) => a[1].at - b[1].at)[0]
        if (!due) return
        timers.delete(due[0])
        due[1].fn()
      }
    },
  }
}

test('no failed claims, no timer', () => {
  const h = harness(FAILED_AT)
  h.setThreads([])
  expect(h.pendingTimers()).toEqual([])
  h.stop()
})

test('a fresh failure arms one wake-up at its expiry, which advances the clock', () => {
  const h = harness(FAILED_AT)
  h.setThreads([failed('a')])
  expect(h.pendingTimers()).toEqual([EXPIRES])
  h.tick(EXPIRES - 1)
  expect(h.attentionNow).toBe(FAILED_AT)
  h.tick(EXPIRES)
  expect(h.attentionNow).toBe(EXPIRES)
  expect(h.pendingTimers()).toEqual([])
  h.stop()
})

test('the earliest of several failures is armed first, then the next', () => {
  const h = harness(FAILED_AT)
  h.setThreads([failed('late', FAILED_AT + 3_600_000), failed('early')])
  expect(h.pendingTimers()).toEqual([EXPIRES])
  h.tick(EXPIRES)
  expect(h.attentionNow).toBe(EXPIRES)
  expect(h.pendingTimers()).toEqual([EXPIRES + 3_600_000])
  h.stop()
})

test('an expiry that passed while timers slept advances on the next change', () => {
  const h = harness(FAILED_AT)
  h.setThreads([failed('a')])
  expect(h.pendingTimers()).toEqual([EXPIRES])
  // The wall clock jumps past the expiry without the timer firing (machine sleep), then anything changes.
  h.jump(EXPIRES + 60_000)
  expect(h.attentionNow).toBe(FAILED_AT)
  h.setThreads([failed('a')])
  expect(h.attentionNow).toBe(EXPIRES + 60_000)
  expect(h.pendingTimers()).toEqual([])
  h.stop()
})

test('dismissing the failure disarms the wake-up', () => {
  const h = harness(FAILED_AT)
  h.setThreads([failed('a')])
  expect(h.pendingTimers()).toEqual([EXPIRES])
  h.setThreads([failed('a')], { attentionDismissals: { a: 10 } })
  expect(h.pendingTimers()).toEqual([])
  h.stop()
})

test('stopping clears the timer and ignores later changes', () => {
  const h = harness(FAILED_AT)
  h.setThreads([failed('a')])
  h.stop()
  expect(h.pendingTimers()).toEqual([])
  h.tick(EXPIRES + 1000)
  expect(h.attentionNow).toBe(FAILED_AT)
})
