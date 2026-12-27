// The spoken label, shared busy action, and shared failure for one
// provision request card (`provisionRequestSpoken.ts`): the label is empty
// until this card claims the head line and the fill lands, and empty in
// every other pane showing the same thread. The busy action and failure
// are the same in every pane, so a press in one disables and labels the
// card in the other, and a failure that settles while away shows and
// speaks on return. The label is keyed to its line, so a new line clears
// the old one first and a delivered line cannot speak again on return.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  claimProvisionRequestSpoken,
  deliverProvisionRequestSpoken,
  provisionRequestBusyAction,
  provisionRequestError,
  provisionRequestHead,
  provisionRequestSpokenEntries,
  releaseProvisionRequestSpoken,
  subscribeProvisionRequestSpoken,
  type ProvisionRequestAction,
} from './provisionRequestSpoken.ts'

interface ProvisionRequestLabel { id: number; text: string }

export function useProvisionRequestSpoken(approvalId: string): { spoken: string; busyAction: ProvisionRequestAction | null; error: string } {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeProvisionRequestSpoken, provisionRequestSpokenEntries, provisionRequestSpokenEntries)
  const [label, setLabel] = useState<ProvisionRequestLabel | null>(null)
  const head = provisionRequestHead(approvalId)
  const headId = head?.id ?? null
  useEffect(() => {
    const current = provisionRequestHead(approvalId)
    if (!current) {
      setLabel(null)
      return
    }
    if (claimProvisionRequestSpoken(approvalId, instance) !== 'pending') return
    // Clear a previous line first: a repeat failure speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.id === current.id ? previous : null))
    const timer = setTimeout(() => {
      setLabel({ id: current.id, text: current.text })
      deliverProvisionRequestSpoken(approvalId, current.id, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another card claims, releases, or
    // delivers, so a remaining card picks the line up.
  }, [approvalId, headId, instance, snapshot])
  useEffect(() => () => releaseProvisionRequestSpoken(approvalId, instance), [approvalId, instance])
  return {
    spoken: head && label?.id === head.id ? label.text : '',
    busyAction: provisionRequestBusyAction(approvalId),
    error: provisionRequestError(approvalId),
  }
}
