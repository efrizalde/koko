// The spoken label for one question deadline (`deadlineSpoken.ts`): empty
// until this hint claims the head line and the fill lands, and empty in
// every other pane showing the same thread. The label is keyed to its
// line, so a new line clears the old one first and a delivered line
// cannot speak again on return.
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
    // The snapshot re-runs this when another hint claims, releases, or
    // delivers, so a remaining hint picks the line up.
  }, [approvalId, headId, instance, snapshot])
  useEffect(() => () => releaseDeadlineSpoken(approvalId, instance), [approvalId, instance])
  return head && label?.id === head.id ? label.text : ''
}
