// The spoken label for one thread's held messages (`heldMessageSpoken.ts`):
// empty until this pane claims the head line and the fill lands, and empty
// in every other pane showing the same thread. The announcer lives with
// the thread panels, not a row, so a result still speaks after the row
// leaves, and a line that settles while away speaks on return. The label
// is keyed to its line, so a new line clears the old one first. If the
// pane holding a delivered line leaves during its hold, a remaining pane
// takes the line and speaks it there.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import {
  claimHeldMessageSpoken,
  deliverHeldMessageSpoken,
  heldMessageHead,
  heldMessageSpokenEntries,
  joinHeldMessageSpoken,
  leaveHeldMessageSpoken,
  subscribeHeldMessageSpoken,
} from './heldMessageSpoken.ts'

interface HeldMessageLabel { seq: number; text: string }

export function useHeldMessageSpoken(scope: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeHeldMessageSpoken, heldMessageSpokenEntries, heldMessageSpokenEntries)
  const [label, setLabel] = useState<HeldMessageLabel | null>(null)
  const filledSeq = useRef<number | null>(null)
  const head = heldMessageHead(scope)
  const headSeq = head?.seq ?? null
  useEffect(() => {
    const current = heldMessageHead(scope)
    if (!current) {
      setLabel(null)
      return
    }
    const claim = claimHeldMessageSpoken(scope, instance)
    // `owned` is a delivered line this pane holds. Fill it only when
    // this pane has not filled it yet: a handed over line arrives
    // delivered, and its label here is still empty.
    if (claim !== 'pending' && !(claim === 'owned' && filledSeq.current !== current.seq)) return
    // Clear a previous line first: a repeat failure speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.seq === current.seq ? previous : null))
    const timer = setTimeout(() => {
      filledSeq.current = current.seq
      setLabel({ seq: current.seq, text: current.text })
      deliverHeldMessageSpoken(scope, current.seq, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another pane claims, leaves, or
    // delivers, so a remaining pane picks the line up.
  }, [scope, headSeq, instance, snapshot])
  useEffect(() => {
    joinHeldMessageSpoken(scope, instance)
    return () => leaveHeldMessageSpoken(scope, instance)
  }, [scope, instance])
  return head && label?.seq === head.seq ? label.text : ''
}
