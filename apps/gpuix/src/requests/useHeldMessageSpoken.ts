// The spoken label for one thread's held messages (`heldMessageSpoken.ts`):
// empty until this pane claims the head line and the fill lands, and empty
// in every other pane showing the same thread. The announcer lives with
// the thread panels, not a row, so a result still speaks after the row
// leaves, and a line that settles while away speaks on return. The label
// is keyed to its line, so a new line clears the old one first and a
// delivered line cannot speak again when the pane returns.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  claimHeldMessageSpoken,
  deliverHeldMessageSpoken,
  heldMessageHead,
  heldMessageSpokenEntries,
  releaseHeldMessageSpoken,
  subscribeHeldMessageSpoken,
} from './heldMessageSpoken.ts'

interface HeldMessageLabel { seq: number; text: string }

export function useHeldMessageSpoken(scope: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeHeldMessageSpoken, heldMessageSpokenEntries, heldMessageSpokenEntries)
  const [label, setLabel] = useState<HeldMessageLabel | null>(null)
  const head = heldMessageHead(scope)
  const headSeq = head?.seq ?? null
  useEffect(() => {
    const current = heldMessageHead(scope)
    if (!current) {
      setLabel(null)
      return
    }
    if (claimHeldMessageSpoken(scope, instance) !== 'pending') return
    // Clear a previous line first: a repeat failure speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.seq === current.seq ? previous : null))
    const timer = setTimeout(() => {
      setLabel({ seq: current.seq, text: current.text })
      deliverHeldMessageSpoken(scope, current.seq, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another pane claims, releases, or
    // delivers, so a remaining pane picks the line up.
  }, [scope, headSeq, instance, snapshot])
  useEffect(() => () => releaseHeldMessageSpoken(scope, instance), [scope, instance])
  return head && label?.seq === head.seq ? label.text : ''
}
