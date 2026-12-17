// Mark all as read from the Projects header: the sweep clears this machine's
// awake unread threads and leaves snoozed and other-machine marks standing.
// The bell's dismiss-all runs the same sweep over its own items.
import { expect, test } from 'bun:test'
import { dismissAllAttention, markAllReadHere, markAllThreadsRead } from './manualUnread.ts'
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

