import { expect, test } from 'bun:test'
import { attentionItems, type AttentionSignals } from '../../../../packages/koko-client/src/threadAttention.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { badgeCount, createBadgeWatcher, normalizeBadgeEnabled, subscribeOnFocusRegain } from './osBadge.ts'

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
  // Attempts, not successes: a refused count is recorded here too.
  const applied: number[] = []
  let threads: Thread[] = []
  let signals: AttentionSignals = {}
  let on = true
  let applyOk = true
  const changeListeners = new Set<() => void>()
  const toggleListeners = new Set<() => void>()
  const focusListeners = new Set<() => void>()
  const watcher = createBadgeWatcher({
    threads: () => threads,
    signals: () => signals,
    enabled: () => on,
    apply: (count) => { applied.push(count); return applyOk },
    subscribe: (listener) => { changeListeners.add(listener); return () => { changeListeners.delete(listener) } },
    subscribeEnabled: (listener) => { toggleListeners.add(listener); return () => { toggleListeners.delete(listener) } },
    subscribeFocus: (listener) => { focusListeners.add(listener); return () => { focusListeners.delete(listener) } },
  })
  return {
    watcher, applied,
    setThreads(next: Thread[], nextSignals: AttentionSignals = {}) { threads = next; signals = nextSignals },
    setEnabled(next: boolean) { on = next; for (const listener of [...toggleListeners]) listener() },
    setApplyOk(next: boolean) { applyOk = next },
    regainFocus() { for (const listener of [...focusListeners]) listener() },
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

test('a refused update resends once when the window regains focus', () => {
  const fake = fakeWatcher()
  fake.setApplyOk(false)
  fake.setThreads([thread('a', { status: 'failed' })])
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1])
  // Still refused: one resend per regain, never a burst.
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 1, 1])
  fake.setApplyOk(true)
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 1, 1, 1])
  // Accepted now: later regains stay quiet.
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 1, 1, 1])
})

test('ordinary refreshes skip a refused unchanged count, one focus regain resends it once', () => {
  const fake = fakeWatcher()
  fake.setApplyOk(false)
  fake.setThreads([thread('a', { status: 'failed' })])
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1])
  // Thread and signal bursts recompute the same count. None of them resend
  // a count the platform already refused.
  fake.watcher.refresh()
  fake.watcher.refresh()
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1])
  // One focus regain resends exactly once, even while still refused.
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 1, 1])
  // Ordinary refreshes stay quiet again after that resend.
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1, 1])

  // The toggle forces a resend even when the count itself did not move:
  // a refused clear to 0 goes out again when the badge is turned off.
  const toggled = fakeWatcher()
  toggled.setThreads([thread('a', { status: 'failed' })])
  toggled.watcher.refresh()
  toggled.setApplyOk(false)
  toggled.setThreads([])
  toggled.watcher.refresh()
  expect(toggled.applied).toEqual([0, 1, 0])
  toggled.watcher.refresh()
  expect(toggled.applied).toEqual([0, 1, 0])
  toggled.setEnabled(false)
  expect(toggled.applied).toEqual([0, 1, 0, 0])
})

test('a refused clear to zero resends 0 on focus regain', () => {
  const fake = fakeWatcher()
  fake.setThreads([thread('a', { status: 'failed' })])
  fake.watcher.refresh()
  fake.setApplyOk(false)
  fake.setThreads([])
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 1, 0])
  fake.setApplyOk(true)
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 1, 0, 0])
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 1, 0, 0])
})

test('a newer success, or a return to the applied count, leaves nothing to resend', () => {
  const fake = fakeWatcher()
  fake.setApplyOk(false)
  fake.setThreads([thread('a', { status: 'failed' }), thread('b', { status: 'failed' })])
  fake.watcher.refresh()
  fake.setApplyOk(true)
  fake.setThreads([thread('a', { status: 'failed' }), thread('b', { status: 'failed' }), thread('c', { status: 'failed' })])
  fake.watcher.refresh()
  expect(fake.applied).toEqual([0, 2, 3])
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 2, 3])

  const healed = fakeWatcher()
  healed.setApplyOk(false)
  healed.setThreads([thread('a', { status: 'failed' })])
  healed.watcher.refresh()
  // The count returns to what the icon already shows: nothing is owed.
  healed.setThreads([])
  healed.watcher.refresh()
  healed.setApplyOk(true)
  healed.regainFocus()
  expect(healed.applied).toEqual([0, 1])
})

test('focus regain with nothing unapplied sends nothing, including right after startup', () => {
  const fake = fakeWatcher()
  fake.regainFocus()
  expect(fake.applied).toEqual([0])
  fake.setThreads([thread('a', { status: 'failed' })])
  fake.watcher.refresh()
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 1])
})

test('toggling off while a failure is remembered resyncs 0, not the pre-toggle count', () => {
  const fake = fakeWatcher()
  fake.setThreads([thread('a', { status: 'failed' }), thread('b', { status: 'failed' })])
  fake.watcher.refresh()
  fake.setApplyOk(false)
  fake.setThreads([thread('a', { status: 'failed' })])
  fake.watcher.refresh()
  fake.setEnabled(false)
  expect(fake.applied).toEqual([0, 2, 1, 0])
  fake.setApplyOk(true)
  fake.regainFocus()
  expect(fake.applied).toEqual([0, 2, 1, 0, 0])
})

test('stop attempts one clear for an unapplied count, none after a successful clear', () => {
  const fake = fakeWatcher()
  fake.setApplyOk(false)
  fake.setThreads([thread('a', { status: 'failed' })])
  fake.watcher.refresh()
  fake.watcher.stop()
  expect(fake.applied).toEqual([0, 1, 0])

  const cleared = fakeWatcher()
  cleared.setThreads([thread('a', { status: 'failed' })])
  cleared.watcher.refresh()
  cleared.setThreads([])
  cleared.watcher.refresh()
  cleared.watcher.stop()
  expect(cleared.applied).toEqual([0, 1, 0])
})

test('the focus edge fires once per regain, not on other window-state events', () => {
  let focused = true
  const stateListeners = new Set<() => void>()
  const subscribeFocus = subscribeOnFocusRegain(
    () => focused,
    (listener) => { stateListeners.add(listener); return () => { stateListeners.delete(listener) } },
  )
  let regains = 0
  const stop = subscribeFocus(() => { regains += 1 })
  const stateEvent = () => { for (const listener of [...stateListeners]) listener() }
  // Move, occlusion, appearance: focus stays true, nothing fires.
  stateEvent()
  stateEvent()
  expect(regains).toBe(0)
  // Losing focus does not fire. Regaining it fires once.
  focused = false
  stateEvent()
  expect(regains).toBe(0)
  focused = true
  stateEvent()
  expect(regains).toBe(1)
  stateEvent()
  expect(regains).toBe(1)
  // Unsubscribed: a later regain stays quiet.
  stop()
  focused = false
  stateEvent()
  focused = true
  stateEvent()
  expect(regains).toBe(1)
})

test('a window that starts unfocused fires on its first regain', () => {
  let focused = false
  const stateListeners = new Set<() => void>()
  const subscribeFocus = subscribeOnFocusRegain(
    () => focused,
    (listener) => { stateListeners.add(listener); return () => { stateListeners.delete(listener) } },
  )
  let regains = 0
  subscribeFocus(() => { regains += 1 })
  for (const listener of [...stateListeners]) listener()
  expect(regains).toBe(0)
  focused = true
  for (const listener of [...stateListeners]) listener()
  expect(regains).toBe(1)
})
