// Personal mention reminders (#443), desktop side: the rules live in the
// shared client (`mentionReminders.ts`); this owns the nav store writes.
// A reminder survives marking its thread read and dismissing notifications;
// jumping to the original message settles exactly that one. The jump reuses
// the pinned-message landing, so older history pages in the same way, and it
// never touches the composer draft: drafts are keyed per thread and the
// composer takes the keyboard back on arrival with its text intact.
import {
  addMentionReminder,
  dismissGroupMentions,
  mentionReminderFromEvent,
  settleMentionReminder,
  type MentionReminder,
} from '../../../../packages/koko-client/src/mentionReminders.ts'
import type { Thread, ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { getFocusedPaneId } from '../state.ts'
import { requestPinJump } from '../transcript/pinJump.ts'
import { openThread } from './history.ts'
import { getNav, setNav } from './store.ts'

/** Record a mention an event just made, unless its thread is already on screen (viewing settles it). */
export function noteMentionEvent(event: ThreadEvent, thread: Thread | undefined, selectedId: string | null) {
  if (!thread || selectedId === event.thread_id) return
  const reminder = mentionReminderFromEvent(event, thread)
  if (!reminder) return
  const next = addMentionReminder(getNav().mentionReminders, reminder)
  if (next !== getNav().mentionReminders) setNav({ mentionReminders: next })
}

/** Jump to the mentioning message and settle its reminder. Draft text and focus are preserved. */
export function jumpToMention(reminder: MentionReminder) {
  setNav({ mentionReminders: settleMentionReminder(getNav().mentionReminders, reminder.id) })
  openThread(reminder.group_id)
  requestPinJump(getFocusedPaneId(), reminder.group_id, {
    message_id: reminder.message_id,
    turn_id: reminder.turn_id,
    seq: reminder.seq,
    role: reminder.role,
    preview: reminder.preview,
    pinned_at: reminder.at,
  })
  queueMicrotask(() => focusThreadComposer(getFocusedPaneId()))
}

/** Dismiss one reminder without viewing it. */
export function dismissMention(id: string) {
  const next = settleMentionReminder(getNav().mentionReminders, id)
  if (next !== getNav().mentionReminders) setNav({ mentionReminders: next })
}

/** Dismiss every reminder of one group thread; other groups keep theirs. */
export function dismissGroupMentionReminders(groupId: string) {
  const next = dismissGroupMentions(getNav().mentionReminders, groupId)
  if (next !== getNav().mentionReminders) setNav({ mentionReminders: next })
}
