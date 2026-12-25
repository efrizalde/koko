// Snooze deadline wakes follow the listed thread array, not every global state publication.
import { expect, test } from 'bun:test'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { followSnoozeWakes, snoozeWakeOsNotice } from './wake.ts'

const thread = (id: string, extra: Record<string, unknown> = {}): Thread =>
  ({
    id,
    project_id: 'p1',
    title: id,
    status: 'idle',
    pinned: false,
    last_seq: 5,
    updated_at: '2026-10-02T00:00:00Z',
    provider: { kind: 'claude-code' },
    permission_mode: 'supervised',
    ...extra,
  }) as unknown as Thread

test('3500 unrelated publications do not rescan the listed threads', () => {
  let reads = 0
  const tracked = (id: string, wake: string | null = null) => {
    const value = thread(id)
    Object.defineProperty(value, 'snooze_woke_at', { enumerable: true, get() { reads++; return wake } })
    return value
  }
  let listed: readonly Thread[] = Array.from({ length: 100 }, (_, i) => tracked(`t${i}`))
  let listener = () => {}
  const wakes: string[] = []
  const stop = followSnoozeWakes({
    threads: () => listed,
    subscribe: (next) => { listener = next; return () => { listener = () => {} } },
    noteWake: (value) => wakes.push(value.id),
  })
  // One initial scan: 100 threads read once.
  expect(reads).toBe(100)
  for (let i = 0; i < 3500; i++) listener()
  expect(reads).toBe(100)
  expect(wakes).toEqual([])

  // A new listed array is scanned once; its deadline wake is delivered.
  listed = [...listed.slice(0, 99), tracked('woke-1', '2026-12-20T01:00:00Z')]
  listener()
  expect(reads).toBe(200)
  expect(wakes).toEqual(['woke-1'])
  for (let i = 0; i < 3500; i++) listener()
  expect(reads).toBe(200)

  // A restarted watch (reconnect) scans the current list again.
  stop()
  listed = Array.from({ length: 100 }, (_, i) => tracked(i === 1 ? 'woke' : `t${i}`, i === 1 ? '2026-12-20T02:00:00Z' : null))
  listener()
  expect(reads).toBe(200)
  const stopAgain = followSnoozeWakes({
    threads: () => listed,
    subscribe: () => () => {},
    noteWake: (value) => wakes.push(value.id),
  })
  expect(reads).toBe(300)
  expect(wakes).toEqual(['woke-1', 'woke'])
  stopAgain()
})

test('a deadline wake posts one system reminder only while the window is unfocused', () => {
  const woke = thread('woke-1', { title: 'Fix login', snooze_woke_at: '2026-12-20T01:00:00Z' })
  expect(snoozeWakeOsNotice(woke, false)).toEqual({
    id: 'snooze-woke:woke-1:2026-12-20T01:00:00Z',
    title: 'Fix login',
    body: 'Snooze ended',
    group: 'woke-1',
  })
  // Focused: the in-app toast is the reminder. No marker: nothing woke.
  expect(snoozeWakeOsNotice(woke, true)).toBeNull()
  expect(snoozeWakeOsNotice(thread('awake'), false)).toBeNull()
  // Another machine's thread keeps its toast and unread mark only, since a
  // click here could not open it on its own machine.
  expect(snoozeWakeOsNotice({ ...woke, machineId: 'm2' } as Thread & { machineId: string }, false)).toBeNull()
  // A later snooze of the same thread carries a new marker, so it posts again.
  const later = thread('woke-1', { title: 'Fix login', snooze_woke_at: '2026-12-20T02:00:00Z' })
  expect(snoozeWakeOsNotice(later, false)?.id).toBe('snooze-woke:woke-1:2026-12-20T02:00:00Z')
  expect(snoozeWakeOsNotice(thread('untitled', { title: '', snooze_woke_at: '2026-12-20T01:00:00Z' }), false)?.title).toBe('Untitled')
})
