// A record thread only audits tool calls another machine made here: list reads hide it, and a live
// event must never surface it in the panel either.
import { expect, test } from 'bun:test'
import type { Thread, ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { getState, set, subscribe } from '../state.ts'
import { liveProgress } from '../liveProgress.ts'
import { toast } from '../shell/toasts.tsx'
import { handleLiveEvent, noteSnoozeWake, onLiveEvent, setSnoozeWakeNotifier, upsertThread } from './live.ts'
import { getNav, setNav } from './store.ts'
import { followSnoozeWakes } from './wake.ts'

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

const event = (kind: string, extra: Record<string, unknown> = {}): ThreadEvent =>
  ({
    kind,
    thread_id: 't1',
    seq: 10,
    at: '2026-12-20T00:00:00Z',
    ...extra,
  }) as unknown as ThreadEvent

const inbound = { machine_id: 'other-1', thread_id: 'caller', title: 'Parent on other' }

test('a live event never lists a record thread, and removes one somehow listed', () => {
  set({ threads: [thread('mine')] })
  upsertThread(thread('record', { inbound, status: 'running' }))
  expect(getState().threads.map((t) => t.id)).toEqual(['mine'])

  // Somehow listed (a stray path): the next live event takes the row back out.
  set({ threads: [thread('record', { inbound }), thread('mine')] })
  upsertThread(thread('record', { inbound, last_seq: 6 }))
  expect(getState().threads.map((t) => t.id)).toEqual(['mine'])

  // A normal thread still lists through the same path.
  upsertThread(thread('fresh'))
  expect(getState().threads.map((t) => t.id).sort()).toEqual(['fresh', 'mine'])
})

test('a newer live revision reopens a settled thread even with identical list metadata', () => {
  const { threads } = getState()
  const { settled } = getNav()
  try {
    set({ threads: [thread('done')] })
    setNav({ settled: { done: { seq: 5, at: 100 } } })
    upsertThread(thread('done', { last_seq: 4 }))
    expect(getNav().settled.done?.seq).toBe(5)
    upsertThread(thread('done', { last_seq: 6 }))
    expect(getNav().settled.done).toBeUndefined()
  } finally {
    set({ threads })
    setNav({ settled })
  }
})

test('an anchored run keeps its replay watermark and feeds taps during a burst', () => {
  const before = { threads: getState().threads, selectedId: getState().selectedId, selectedMachineId: getState().selectedMachineId }
  const beforeNav = getNav()
  let tapped = 0
  const stopTap = onLiveEvent(() => { tapped++ })
  try {
    liveProgress.clearAll()
    set({ threads: [thread('t1')], selectedId: null, selectedMachineId: undefined })
    let seq = 100
    const chunk = (delta: string) => event('tool_call_output_delta', { thread_id: 't1', tool_call_id: 'c1', delta, seq: ++seq })
    // Mid-run join: small chunks accumulate until the step anchors the run.
    handleLiveEvent(chunk('x'.repeat(10)))
    handleLiveEvent(chunk('x'.repeat(10)))
    expect(liveProgress.get(null, 't1')).toBeUndefined()
    handleLiveEvent(chunk('x'.repeat(12)))
    const anchored = Date.parse('2026-12-20T00:00:00Z')
    expect(liveProgress.get(null, 't1')).toBe(anchored)

    for (let i = 0; i < 3500; i++) handleLiveEvent(chunk('y'.repeat(100)))
    expect(tapped).toBe(3503)
    expect(liveProgress.get(null, 't1')).toBe(anchored)

    // A late terminal event older than the latest chunk must not clear the run.
    handleLiveEvent(event('turn_completed', { thread_id: 't1', seq: seq - 1, stop_reason: 'completed', quiet: true, usage: {}, duration_ms: 1 }))
    expect(liveProgress.get(null, 't1')).toBe(anchored)
    // Ending the turn clears the anchor; the next run anchors again.
    handleLiveEvent(event('turn_completed', { thread_id: 't1', seq: ++seq, stop_reason: 'completed', quiet: true, usage: {}, duration_ms: 1 }))
    expect(liveProgress.get(null, 't1')).toBeUndefined()
  } finally {
    stopTap()
    liveProgress.clearAll()
    set({ threads: before.threads, selectedId: before.selectedId, selectedMachineId: before.selectedMachineId })
    setNav(beforeNav)
  }
})

test('live events keep mention, status and turn attention rules', () => {
  const before = { threads: getState().threads, selectedId: getState().selectedId, selectedMachineId: getState().selectedMachineId }
  const beforeNav = getNav()
  try {
    liveProgress.clearAll()
    set({ threads: [thread('group', { members: [{ path: 'api' }] })], selectedId: null, selectedMachineId: undefined })
    setNav({ mentionReminders: [], automaticUnread: {}, manualUnread: [], attentionDismissals: {} })
    handleLiveEvent(event('assistant_message_completed', {
      thread_id: 'group', turn_id: 'turn-1', seq: 11, message_id: 'm1', origin: { kind: 'root' },
      text: '@you decide the api shape', thinking: null,
    }))
    expect(getNav().mentionReminders.map((reminder) => reminder.id)).toEqual(['group:m1'])

    // A mention in the selected thread raises no reminder.
    set({ selectedId: 'group' })
    handleLiveEvent(event('assistant_message_completed', {
      thread_id: 'group', turn_id: 'turn-1', seq: 12, message_id: 'm2', origin: { kind: 'root' },
      text: '@you again', thinking: null,
    }))
    expect(getNav().mentionReminders.map((reminder) => reminder.id)).toEqual(['group:m1'])
    set({ selectedId: null })

    // Status changes fold into the list; a completed quiet/unwatched turn marks attention once.
    handleLiveEvent(event('thread_updated', { thread: thread('group', { members: [{ path: 'api' }], status: 'running', last_seq: 12 }), seq: 13 }))
    expect(getState().threads.find((item) => item.id === 'group')?.status).toBe('running')
    handleLiveEvent(event('turn_completed', {
      thread_id: 'group', turn_id: 'turn-1', seq: 14, stop_reason: 'completed', quiet: false, usage: {}, duration_ms: 1,
    }))
    expect(getNav().automaticUnread.group).toBe(true)
    expect(getNav().unread.group).toBe(true)

    setNav({ automaticUnread: {}, manualUnread: [] })
    handleLiveEvent(event('turn_completed', {
      thread_id: 'group', turn_id: 'turn-2', seq: 15, stop_reason: 'completed', quiet: true, usage: {}, duration_ms: 1,
    }))
    handleLiveEvent(event('turn_completed', {
      thread_id: 'group', turn_id: 'turn-3', seq: 16, stop_reason: 'failed', usage: {}, duration_ms: 1,
    }))
    expect(getNav().automaticUnread.group).toBeUndefined()
  } finally {
    liveProgress.clearAll()
    set({ threads: before.threads, selectedId: before.selectedId, selectedMachineId: before.selectedMachineId })
    setNav(beforeNav)
  }
})

test('deadline wakes deliver on list updates, reconnect and machine changes, once per snooze', () => {
  const before = { threads: getState().threads, selectedId: getState().selectedId, selectedMachineId: getState().selectedMachineId }
  const beforeNav = getNav()
  const wake = '2026-12-20T01:00:00Z'
  let stop = () => {}
  try {
    set({ threads: [thread('wake-local', { snooze_woke_at: wake })], selectedId: null, selectedMachineId: undefined })
    setNav({ snoozeWokeSeen: {}, automaticUnread: {}, manualUnread: [], attentionDismissals: {} })
    stop = followSnoozeWakes({ threads: () => getState().threads, subscribe, noteWake: noteSnoozeWake })
    expect(getNav().snoozeWokeSeen['wake-local']).toBe(wake)
    expect(getNav().unread['wake-local']).toBe(true)

    // Marked read, 3500 unrelated publications do not re-remind or rescan the list.
    setNav({ automaticUnread: {}, manualUnread: [] })
    for (let i = 0; i < 3500; i++) set({ open: getState().open })
    expect(getNav().unread['wake-local']).toBeUndefined()

    // A wake missed while disconnected delivers when the watch starts again.
    stop()
    const later = '2026-12-20T02:00:00Z'
    set({ threads: [thread('wake-local', { snooze_woke_at: later })] })
    expect(getNav().snoozeWokeSeen['wake-local']).toBe(wake)
    stop = followSnoozeWakes({ threads: () => getState().threads, subscribe, noteWake: noteSnoozeWake })
    expect(getNav().snoozeWokeSeen['wake-local']).toBe(later)
    expect(getNav().unread['wake-local']).toBe(true)

    // A live thread update carries its wake marker through the same path.
    setNav({ automaticUnread: {}, manualUnread: [] })
    const liveWake = '2026-12-20T02:30:00Z'
    handleLiveEvent(event('thread_updated', { thread: thread('wake-event', { snooze_woke_at: liveWake }), seq: 20 }))
    expect(getNav().snoozeWokeSeen['wake-event']).toBe(liveWake)
    expect(getNav().unread['wake-event']).toBe(true)

    // A merged list update from another machine delivers its thread's wake.
    setNav({ automaticUnread: {}, manualUnread: [] })
    const remoteWake = '2026-12-20T03:00:00Z'
    set({ threads: [{ ...thread('remote-1', { snooze_woke_at: remoteWake }), machineId: 'm2' } as Thread] })
    expect(getNav().snoozeWokeSeen['remote-1']).toBe(remoteWake)
    expect(getNav().unread['remote-1']).toBe(true)

    // The selected remote thread records the wake without an unread mark or reminder toast.
    setNav({ automaticUnread: {}, manualUnread: [] })
    set({ selectedId: 'remote-1', selectedMachineId: 'm2' })
    const newest = '2026-12-20T04:00:00Z'
    set({ threads: [{ ...thread('remote-1', { snooze_woke_at: newest }), machineId: 'm2' } as Thread] })
    expect(getNav().snoozeWokeSeen['remote-1']).toBe(newest)
    expect(getNav().unread['remote-1']).toBeUndefined()

    // The selected local thread does the same.
    setNav({ automaticUnread: {}, manualUnread: [] })
    set({ selectedId: 'wake-event', selectedMachineId: undefined })
    const localNewest = '2026-12-20T04:30:00Z'
    set({ threads: [thread('wake-event', { snooze_woke_at: localNewest })] })
    expect(getNav().snoozeWokeSeen['wake-event']).toBe(localNewest)
    expect(getNav().unread['wake-event']).toBeUndefined()
  } finally {
    stop()
    toast.dismiss()
    set({ threads: before.threads, selectedId: before.selectedId, selectedMachineId: before.selectedMachineId })
    setNav(beforeNav)
  }
})

test('a deadline wake notifies the system reminder once, and not for the open thread', () => {
  const before = { selectedId: getState().selectedId, selectedMachineId: getState().selectedMachineId }
  const beforeNav = getNav()
  const notified: string[] = []
  const clear = setSnoozeWakeNotifier((value) => notified.push(value.id))
  try {
    set({ selectedId: null, selectedMachineId: undefined })
    setNav({ snoozeWokeSeen: {}, automaticUnread: {}, manualUnread: [] })
    const woke = thread('wake-notify', { snooze_woke_at: '2026-12-20T01:00:00Z' })
    noteSnoozeWake(woke)
    noteSnoozeWake(woke)
    expect(notified).toEqual(['wake-notify'])
    // The open thread records its wake quietly: no toast, no system reminder.
    set({ selectedId: 'wake-open' })
    noteSnoozeWake(thread('wake-open', { snooze_woke_at: '2026-12-20T02:00:00Z' }))
    expect(notified).toEqual(['wake-notify'])
    expect(getNav().snoozeWokeSeen['wake-open']).toBe('2026-12-20T02:00:00Z')
  } finally {
    clear()
    toast.dismiss()
    set(before)
    setNav(beforeNav)
  }
})
