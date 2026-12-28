// The spoken label, shared busy action, and shared failure for one
// password prompt card (`promptRequestSpoken.ts`): the label is empty
// until this card claims the head line and the fill lands, and empty in
// every other pane showing the same thread. The busy action and failure
// are the same in every pane, so a press in one disables and labels the
// card in the other, and a failure that settles while away shows and
// speaks on return. A delivered owner leaving inside the hold hands the
// filled label to a remaining pane for the rest of the hold, while both
// panes staying keeps exactly one filled region. The label is keyed to
// its line, so a new line clears the old one first and a delivered line
// cannot speak again on a later return.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  claimPromptRequestSpoken,
  deliverPromptRequestSpoken,
  promptRequestBusyAction,
  promptRequestError,
  promptRequestHead,
  promptRequestLanded,
  promptRequestSpokenEntries,
  releasePromptRequestSpoken,
  retainPromptRequestSpoken,
  subscribePromptRequestSpoken,
  type PromptRequestAction,
} from './promptRequestSpoken.ts'

interface PromptRequestLabel { id: number; text: string }

export function usePromptRequestSpoken(approvalId: string): { spoken: string; busyAction: PromptRequestAction | null; error: string; landed: boolean } {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribePromptRequestSpoken, promptRequestSpokenEntries, promptRequestSpokenEntries)
  const [label, setLabel] = useState<PromptRequestLabel | null>(null)
  const head = promptRequestHead(approvalId)
  const headId = head?.id ?? null
  useEffect(() => {
    retainPromptRequestSpoken(approvalId, instance)
    return () => releasePromptRequestSpoken(approvalId, instance)
  }, [approvalId, instance])
  useEffect(() => {
    const current = promptRequestHead(approvalId)
    if (!current) {
      setLabel(null)
      return
    }
    const claim = claimPromptRequestSpoken(approvalId, instance)
    if (claim === 'delivered') {
      // This pane owns the delivered line, first fill or handed over
      // when the owner left inside the hold: hold its words here.
      setLabel(previous => (previous?.id === current.id ? previous : { id: current.id, text: current.text }))
      return
    }
    if (claim !== 'pending') return
    // Clear a previous line first: a repeat failure speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.id === current.id ? previous : null))
    const timer = setTimeout(() => {
      // Read the head again at fill time: updated ask words may have
      // replaced the line this effect claimed.
      const latest = promptRequestHead(approvalId)
      if (!latest || claimPromptRequestSpoken(approvalId, instance) !== 'pending') return
      setLabel({ id: latest.id, text: latest.text })
      deliverPromptRequestSpoken(approvalId, latest.id, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another card claims, releases, or
    // delivers, so a remaining card picks the line up.
  }, [approvalId, headId, instance, snapshot])
  return {
    spoken: head && label?.id === head.id ? label.text : '',
    busyAction: promptRequestBusyAction(approvalId),
    error: promptRequestError(approvalId),
    landed: promptRequestLanded(approvalId),
  }
}
