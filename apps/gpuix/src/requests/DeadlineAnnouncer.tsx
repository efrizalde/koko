// Shell live regions for question deadlines (`deadlineSpoken.ts`). They
// stay mounted when a question card or a pane leaves, so a pending expiry
// still fills and a delivered expiry keeps its label for the rest of the
// hold instead of flash-clearing with the card.
import { useSyncExternalStore } from 'react'
import { deadlineSpokenEntries, subscribeDeadlineSpoken } from './deadlineSpoken.ts'
import { useDeadlineSpoken } from './useDeadlineSpoken.ts'

function DeadlineLineAnnouncer({ approvalId }: { approvalId: string }) {
  const spoken = useDeadlineSpoken(approvalId)
  return <div testId="deadline-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
}

export function DeadlineAnnouncer() {
  const entries = useSyncExternalStore(subscribeDeadlineSpoken, deadlineSpokenEntries, deadlineSpokenEntries)
  return <>{[...entries].filter(([, entry]) => entry.queue.length > 0).map(([approvalId]) => <DeadlineLineAnnouncer key={approvalId} approvalId={approvalId} />)}</>
}
