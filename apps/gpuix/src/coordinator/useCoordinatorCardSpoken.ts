// The spoken label, shared busy action, and shared failure for one
// Coordinator card (`coordinatorCardSpoken.ts`): the label is empty until
// this card claims the head line and the fill lands, and empty in every
// other pane showing the same thread. The busy action and failure are the
// same in every pane, so a press in one disables and labels the card in
// the other, and a failure that settles while away shows and speaks on
// return. The label is keyed to its line, so a new line clears the old one
// first and a delivered line cannot speak again when the card returns.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  claimCoordinatorCardSpoken,
  coordinatorCardBusyAction,
  coordinatorCardError,
  coordinatorCardHead,
  coordinatorCardSpokenEntries,
  deliverCoordinatorCardSpoken,
  releaseCoordinatorCardSpoken,
  subscribeCoordinatorCardSpoken,
  type CoordinatorCardAction,
} from './coordinatorCardSpoken.ts'

interface CoordinatorCardLabel { id: number; text: string }

export function useCoordinatorCardSpoken(approvalId: string): { spoken: string; busyAction: CoordinatorCardAction | null; error: string } {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeCoordinatorCardSpoken, coordinatorCardSpokenEntries, coordinatorCardSpokenEntries)
  const [label, setLabel] = useState<CoordinatorCardLabel | null>(null)
  const head = coordinatorCardHead(approvalId)
  const headId = head?.id ?? null
  useEffect(() => {
    const current = coordinatorCardHead(approvalId)
    if (!current) {
      setLabel(null)
      return
    }
    if (claimCoordinatorCardSpoken(approvalId, instance) !== 'pending') return
    // Clear a previous line first: a repeat failure speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.id === current.id ? previous : null))
    const timer = setTimeout(() => {
      setLabel({ id: current.id, text: current.text })
      deliverCoordinatorCardSpoken(approvalId, current.id, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another card claims, releases, or
    // delivers, so a remaining card picks the line up.
  }, [approvalId, headId, instance, snapshot])
  useEffect(() => () => releaseCoordinatorCardSpoken(approvalId, instance), [approvalId, instance])
  return {
    spoken: head && label?.id === head.id ? label.text : '',
    busyAction: coordinatorCardBusyAction(approvalId),
    error: coordinatorCardError(approvalId),
  }
}
