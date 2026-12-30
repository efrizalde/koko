// Mark all as read from the Projects header: the sweep clears this machine's
// awake unread threads and leaves snoozed and other-machine marks standing.
// The bell's dismiss-all runs the same sweep over its own items.
import { expect, test } from 'bun:test'
import { clearAutomaticUnread, dismissAllAttention, markAllReadHere, markAllThreadsRead, toggleThreadRead } from './manualUnread.ts'
import { desktopDeviceId } from './device.ts'
import { getNav, setNav } from './store.ts'
import { getState, set, type StateThread } from '../state.ts'

const thread = (id: string, extra: Partial<StateThread> = {}): StateThread =>
  ({ id, title: id, status: 'idle', last_seq: 10, ...extra }) as StateThread

const future = () => new Date(Date.now() + 60_000).toISOString()

function seed() {
  set({
    threads: [
      thread('here'),
      thread('also-here'),
      thread('snoozed', { snoozed_until: future() }),
      thread('elsewhere', { machineId: 'other-machine' }),
      thread('read'),
    ],
  })
  setNav({
    automaticUnread: { here: true, 'also-here': true, snoozed: true, elsewhere: true },
    manualUnread: [],
    attentionDismissals: {},
  })
}

test('a visible side reply clears only its automatic unread mark', () => {
  seed()
  const mark = { thread_id: 'here', device_id: desktopDeviceId(), token: 'side', marked_at: new Date().toISOString() }
  setNav({ manualUnread: [mark] })
  clearAutomaticUnread('here')
  expect(getNav().automaticUnread.here).toBeUndefined()
  expect(getNav().unread['also-here']).toBe(true)
  expect(getNav().manualUnread).toEqual([mark])
  expect(getNav().unread.here).toBe(true)
})

test('mark all as read clears this machine awake unread only', () => {
  seed()
  expect(markAllReadHere(getState().threads, getNav().unread).map((t) => t.id)).toEqual(['here', 'also-here'])
  markAllThreadsRead()
  expect(getNav().automaticUnread).toEqual({ snoozed: true, elsewhere: true })
  expect(getNav().unread).toEqual({ snoozed: true, elsewhere: true })
  // A second sweep has nothing in scope left to clear.
  expect(markAllReadHere(getState().threads, getNav().unread)).toEqual([])
})

test('dismiss all shares the sweep and leaves unnamed marks standing', () => {
  seed()
  dismissAllAttention([{ thread: { id: 'here' } }])
  expect(getNav().automaticUnread).toEqual({ 'also-here': true, snoozed: true, elsewhere: true })
  expect(getNav().attentionDismissals).toEqual({ here: 10 })
})

test('toggle flips the result marker under the menu permissions', () => {
  seed()
  // Unread to read clears the finished-unseen mark at once.
  expect(toggleThreadRead('here')).toBe(true)
  expect(getNav().unread.here).toBeUndefined()
  // Read to unread goes through mark-unread, lifting any dismissal.
  setNav({ attentionDismissals: { read: 10 } })
  expect(toggleThreadRead('read')).toBe(true)
  expect(getNav().attentionDismissals.read).toBeUndefined()
  // Waiting and errored threads do not toggle, like the hidden menu action.
  set({ threads: [...getState().threads, thread('waiting', { status: 'awaiting-approval' }), thread('errored', { status: 'failed' })] })
  expect(toggleThreadRead('waiting')).toBe(false)
  expect(toggleThreadRead('errored')).toBe(false)
  expect(toggleThreadRead('missing')).toBe(false)
})

test("toggle never clears another device's manual mark", () => {
  seed()
  setNav({
    automaticUnread: {},
    manualUnread: [{ thread_id: 'read', device_id: 'phone-1', token: 't1', marked_at: new Date().toISOString() }],
  })
  expect(getNav().unread.read).toBe(true)
  expect(toggleThreadRead('read')).toBe(false)
  expect(getNav().unread.read).toBe(true)
  // This device's own mark toggles off by its tokened receipt.
  setNav({
    manualUnread: [{ thread_id: 'read', device_id: desktopDeviceId(), token: 't2', marked_at: new Date().toISOString() }],
  })
  expect(toggleThreadRead('read')).toBe(true)
})
