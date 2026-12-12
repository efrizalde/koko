import { expect, test } from 'bun:test'
import { attentionItems, type AttentionSignals } from '../../../../packages/koko-client/src/threadAttention.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { badgeCount, createBadgeWatcher, normalizeBadgeEnabled } from './osBadge.ts'

const thread = (id: string, over: Partial<Thread> = {}): Thread => ({
  id, title: id, project_id: 'p1', status: 'idle', updated_at: new Date(Date.now() - 60_000).toISOString(), last_seq: 10,
  provider: { kind: 'claude-code', instance: 'default' },
  ...over,
} as unknown as Thread)

test('the count is exactly the shared attention model, verified against it', () => {
  const threads = [
    thread('blocked', { status: 'awaiting-approval' }),
    thread('failed', { status: 'failed' }),
    thread('done', { status: 'idle' }),
    thread('seen', { status: 'idle' }),
    thread('running', { status: 'running' }),
    thread('child', { status: 'failed', parent_thread_id: 'blocked' }),
    thread('archived', { status: 'failed', /* archived below */ }),
    thread('dismissed', { status: 'failed' }),
    thread('parent-of-waiting-agent', { status: 'running' }),
  ]
  threads[6] = thread('archived', { status: 'archived' })
  const signals: AttentionSignals = {
    unread: { done: true },
    attentionDismissals: { dismissed: 10 },
    pending: { 'parent-of-waiting-agent': { child: 'question' } },
  }
  expect(badgeCount(threads, signals)).toBe(attentionItems(threads, signals).length)
  // blocked + failed + done-unseen + the parent whose agent waits; seen, running, child, archived, dismissed stay out.
  expect(badgeCount(threads, signals)).toBe(4)
})

test('viewing or dismissing a thread decrements the count, and new events bring a dismissal back', () => {
  const done = thread('done')
  const failed = thread('failed', { status: 'failed', last_seq: 5 })
  expect(badgeCount([done, failed], { unread: { done: true } })).toBe(2)
  // Viewed: the unread mark goes, the count drops.
  expect(badgeCount([done, failed], { unread: {} })).toBe(1)
  // Dismissed at its last event: waved off.
  expect(badgeCount([failed], { attentionDismissals: { failed: 5 } })).toBe(0)
  // A newer event than the dismissal: it asks again.
  expect(badgeCount([{ ...failed, last_seq: 6 }], { attentionDismissals: { failed: 5 } })).toBe(1)
})

test('threads on other machines count through the same signals, away or not', () => {
  const remote = { ...thread('remote-blocked', { status: 'awaiting-approval' }), machineId: 'vps' } as unknown as Thread
  const remoteDone = { ...thread('remote-done'), machineId: 'vps' } as unknown as Thread
  // An away machine's blocked thread still waits on the reader, exactly as the in-app list shows it.
  expect(badgeCount([remote, remoteDone], { unread: { 'remote-done': true } })).toBe(2)
  expect(badgeCount([remote], {})).toBe(1)
})

test('the toggle defaults on and only a stored boolean turns it off', () => {
  expect(normalizeBadgeEnabled(undefined)).toBe(true)
  expect(normalizeBadgeEnabled('no')).toBe(true)
  expect(normalizeBadgeEnabled(false)).toBe(false)
  expect(normalizeBadgeEnabled(true)).toBe(true)
})

function fakeWatcher() {
  const applied: number[] = []
  let threads: Thread[] = []
  let signals: AttentionSignals = {}
  let on = true
  const changeListeners = new Set<() => void>()
  const toggleListeners = new Set<() => void>()
  const watcher = createBadgeWatcher({
    threads: () => threads,
    signals: () => signals,
    enabled: () => on,
    apply: (count) => applied.push(count),
    subscribe: (listener) => { changeListeners.add(listener); return () => { changeListeners.delete(listener) } },
    subscribeEnabled: (listener) => { toggleListeners.add(listener); return () => { toggleListeners.delete(listener) } },
  })
  return {
    watcher, applied,
    setThreads(next: Thread[], nextSignals: AttentionSignals = {}) { threads = next; signals = nextSignals },
    setEnabled(next: boolean) { on = next; for (const listener of [...toggleListeners]) listener() },
  }
}

test('the watcher applies on change, dedupes, honors the toggle, and clears on stop', () => {
  const fake = fakeWatcher()
  // Startup applies the current count (nothing needs attention yet).
  expect(fake.applied).toEqual([0])
  fake.setThreads([thread('a', { status: 'failed' })])
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1])
  // Same count again: no platform call.
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1])
  fake.setThreads([thread('a', { status: 'failed' }), thread('b', { status: 'awaiting-approval' })])
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1, 2])
  // Toggle off clears at once; changes while off stay quiet.
  fake.setEnabled(false)
  expect(fake.applied).toEqual([0, 1, 2, 0])
  fake.setThreads([])
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1, 2, 0])
  // Toggle back on applies the live count.
  fake.setThreads([thread('c', { status: 'failed' })])
  fake.setEnabled(true)
  expect(fake.applied).toEqual([0, 1, 2, 0, 1])
  // Stop clears a standing badge.
  fake.watcher.stop()
  expect(fake.applied).toEqual([0, 1, 2, 0, 1, 0])
})
