// The spoken label for one approval card (`approvalSpoken.ts`): empty
// until this card claims the head line and the fill lands, and empty in
// every other pane showing the same thread. The label is keyed to its
// line, so a new line clears the old one first. A delivered line whose
// owner pane leaves transfers here for the rest of its hold.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  approvalHead,
  approvalSpokenEntries,
  claimApprovalSpoken,
  deliverApprovalSpoken,
  releaseApprovalSpoken,
  retainApprovalSpoken,
  subscribeApprovalSpoken,
} from './approvalSpoken.ts'

interface ApprovalLabel { id: number; text: string }

export function useApprovalSpoken(approvalId: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeApprovalSpoken, approvalSpokenEntries, approvalSpokenEntries)
  const [label, setLabel] = useState<ApprovalLabel | null>(null)
  const head = approvalHead(approvalId)
  const headId = head?.id ?? null
  useEffect(() => {
    const current = approvalHead(approvalId)
    if (!current) {
      setLabel(null)
      return
    }
    const claim = claimApprovalSpoken(approvalId, instance)
    // A delivered line transferred from a leaving owner fills at once, for the rest of its hold.
    if (claim === 'delivered') {
      setLabel(previous => (previous?.id === current.id ? previous : { id: current.id, text: current.text }))
      return
    }
    if (claim !== 'pending') return
    // Clear a previous line first: a repeat failure speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.id === current.id ? previous : null))
    const timer = setTimeout(() => {
      setLabel({ id: current.id, text: current.text })
      deliverApprovalSpoken(approvalId, current.id, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another card claims, releases, or
    // delivers, so a remaining card picks the line up.
  }, [approvalId, headId, instance, snapshot])
  // A mounted idle card keeps its spoken claim: cleanup evicting it would repeat the ask on the next offer.
  useEffect(() => retainApprovalSpoken(approvalId), [approvalId])
  useEffect(() => () => releaseApprovalSpoken(approvalId, instance), [approvalId, instance])
  return head && label?.id === head.id ? label.text : ''
}
