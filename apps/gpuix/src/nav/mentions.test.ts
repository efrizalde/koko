// Mention reminders (#443) in the nav store: they survive marking the thread
// read, dismissal stays inside its group, and a mention in the open thread
// never raises one.
import { expect, test } from 'bun:test'
import type { Thread, ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { dismissGroupMentionReminders, dismissMention, noteMentionEvent } from './mentions.ts'
import { getNav, setNav } from './store.ts'

const group = (id: string): Thread =>
  ({ id, title: id, members: [{ path: 'api' }, { path: 'web' }] }) as unknown as Thread

const mention = (threadId: string, messageId: string): ThreadEvent =>
  ({
    kind: 'assistant_message_completed',
    thread_id: threadId,
    turn_id: `t-${messageId}`,
    seq: 7,
    at: '2026-12-14T01:00:00.000Z',
    message_id: messageId,
    origin: { kind: 'root' },
    text: '@you decide the api shape',
    thinking: null,
  }) as unknown as ThreadEvent

test('a mention reminder survives marking the thread read and dismissing notifications', () => {
  setNav({ mentionReminders: [], unread: { g1: true }, attentionDismissals: {} })
  noteMentionEvent(mention('g1', 'm1'), group('g1'), 'other')
  expect(getNav().mentionReminders.map((r) => r.id)).toEqual(['g1:m1'])
  // Mark read + dismiss-all touch unread/dismissals only.
  setNav({ unread: {}, attentionDismissals: { g1: 99 } })
  expect(getNav().mentionReminders).toHaveLength(1)
})

test('dismissal is per group and settling is exactly once', () => {
  setNav({ mentionReminders: [] })
  noteMentionEvent(mention('g1', 'm1'), group('g1'), null)
  noteMentionEvent(mention('g2', 'm1'), group('g2'), null)
  dismissGroupMentionReminders('g1')
  expect(getNav().mentionReminders.map((r) => r.id)).toEqual(['g2:m1'])
  dismissMention('g2:m1')
  dismissMention('g2:m1')
  expect(getNav().mentionReminders).toEqual([])
})

test('a mention in the open thread, or outside a group thread, raises nothing', () => {
  setNav({ mentionReminders: [] })
  noteMentionEvent(mention('g1', 'm1'), group('g1'), 'g1')
  noteMentionEvent(mention('solo', 'm1'), { id: 'solo', members: [] } as unknown as Thread, null)
  expect(getNav().mentionReminders).toEqual([])
})
