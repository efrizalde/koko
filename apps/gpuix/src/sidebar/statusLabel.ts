import { THREAD_PROBLEM_LABEL } from '../../../../packages/koko-client/src/threadProblem.ts'
import type { Thread, ThreadActivityState } from '../../../../packages/koko-client/src/types.ts'

/**
 * The words for a thread row's status glyph, in the glyph's own precedence:
 * pending, working, failed, monitoring, unread, then pinned. A pending badge
 * already says which wait it is, so its text wins. A damaged thread names
 * the damage instead of the generic failure or archive state. An archived
 * thread with no glyph still names itself; an idle read thread has no
 * status to name.
 */
export function threadStatusLabel(
  status: Thread['status'] | null,
  activity?: ThreadActivityState,
  unread?: boolean,
  pinned?: boolean,
  badge?: string | null,
  problem?: boolean,
): string | null {
  if (badge) return badge
  if (status === 'awaiting-approval') return 'Pending approval'
  if (status === 'running' || activity === 'working') return 'Working'
  if (problem) return THREAD_PROBLEM_LABEL
  if (status === 'failed') return 'Failed'
  if (activity === 'monitoring') return 'Monitoring'
  if (unread) return 'Unread'
  if (pinned) return 'Pinned'
  if (status === 'archived') return 'Archived'
  return null
}
