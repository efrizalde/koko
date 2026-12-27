// The spoken label, shared busy press, and shared press failure for one
// permission card (`permissionSpoken.ts`): the label is empty until this card
// claims the head line and the fill lands, and empty in every other pane
// showing the same thread. The busy press and failure are the same in every
// pane, so a press in one disables and labels the waiting controls in the
// other, and a failure that settles while away shows and speaks on return.
// The label is keyed to its line, so a new line clears the old one first and
// a delivered line cannot speak again when the card returns.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  claimPermissionSpoken,
  deliverPermissionSpoken,
  permissionBusyAction,
  permissionError,
  permissionHead,
  permissionSpokenEntries,
  releasePermissionSpoken,
  subscribePermissionSpoken,
  type PermissionAction,
} from './permissionSpoken.ts'

interface PermissionLabel { id: number; text: string }

export function usePermissionSpoken(approvalId: string): { spoken: string; busyAction: PermissionAction | null; error: string } {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribePermissionSpoken, permissionSpokenEntries, permissionSpokenEntries)
  const [label, setLabel] = useState<PermissionLabel | null>(null)
  const head = permissionHead(approvalId)
  const headId = head?.id ?? null
  useEffect(() => {
    const current = permissionHead(approvalId)
    if (!current) {
      setLabel(null)
      return
    }
    if (claimPermissionSpoken(approvalId, instance) !== 'pending') return
    // Clear a previous line first: a repeat phase or failure speaks the same
    // words, and an unchanged label would not announce again.
    setLabel(previous => (previous?.id === current.id ? previous : null))
    const timer = setTimeout(() => {
      setLabel({ id: current.id, text: current.text })
      deliverPermissionSpoken(approvalId, current.id, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another card claims, releases, or
    // delivers, so a remaining card picks the line up.
  }, [approvalId, headId, instance, snapshot])
  useEffect(() => () => releasePermissionSpoken(approvalId, instance), [approvalId, instance])
  return {
    spoken: head && label?.id === head.id ? label.text : '',
    busyAction: permissionBusyAction(approvalId),
    error: permissionError(approvalId),
  }
}
