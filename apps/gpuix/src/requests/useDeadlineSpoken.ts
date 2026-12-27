// The spoken label for one question deadline (`deadlineSpoken.ts`), owned
// by the shell announcer: empty until it claims the head line and the fill
// lands. The card and its panes never own the label, so either leaving
// cannot strand a pending line or clear a delivered one early. The label
// is keyed to its line, so a new line clears the old one first and a
// delivered line cannot speak again on return.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  claimDeadlineSpoken,
  deadlineHead,
  deadlineSpokenEntries,
  deliverDeadlineSpoken,
  releaseDeadlineSpoken,
  subscribeDeadlineSpoken,
} from './deadlineSpoken.ts'

interface DeadlineLabel { id: number; text: string }

export function useDeadlineSpoken(approvalId: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeDeadlineSpoken, deadlineSpokenEntries, deadlineSpokenEntries)
  const [label, setLabel] = useState<DeadlineLabel | null>(null)
  const head = deadlineHead(approvalId)
  const headId = head?.id ?? null
  useEffect(() => {
    const current = deadlineHead(approvalId)
    if (!current) {
      setLabel(null)
      return
    }
    if (claimDeadlineSpoken(approvalId, instance) !== 'pending') return
    // Clear a previous line first: a repeat phase speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.id === current.id ? previous : null))
    const timer = setTimeout(() => {
      // Read the head again at fill time: a newer phase may have replaced
      // the line this effect claimed.
      const latest = deadlineHead(approvalId)
      if (!latest || claimDeadlineSpoken(approvalId, instance) !== 'pending') return
      setLabel({ id: latest.id, text: latest.text })
      deliverDeadlineSpoken(approvalId, latest.id, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when a line is offered, replaced, or
    // advances after its hold.
  }, [approvalId, headId, instance, snapshot])
  useEffect(() => () => releaseDeadlineSpoken(approvalId, instance), [approvalId, instance])
  return head && label?.id === head.id ? label.text : ''
}
