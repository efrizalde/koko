import type { NotificationStatus } from '../native/notifications.ts'

/**
 * What a screen reader hears for the Notification access row. The row
 * description is plain text with no live role, so the permission state
 * resolving, a test running, and access changing all landed in silence.
 * The settled line is the visible description word for word, passed in
 * from the row so speech and screen cannot drift. A test that throws
 * keeps its toast as the spoken source for the failure.
 */
export function notificationsSpoken(state: {
  known: boolean
  busy: boolean
  permission: NotificationStatus
  description: string
}): string {
  if (!state.known) return 'Checking notification access.'
  if (state.busy) return state.permission === 'granted' ? 'Sending a test notification.' : 'Checking notification access.'
  return state.description
}
