// The spoken label for one plan strip (`planStripSpoken.ts`): empty until
// this strip claims the current line and the fill lands, empty in every
// other pane showing the same thread. A filled line holds while newer steps
// arrive, then clears before the newest line fills, so a repeat of the same
// words still speaks. Switching the strip to another turn consumes the
// delivered label, so switching back stays silent.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { claimPlanStrip, deliverPlanStrip, planStripEntries, planStripLabelFor, releasePlanStrip, subscribePlanStrip, type PlanStripLabel } from './planStripSpoken.ts'

export function usePlanStripSpoken(key: string, line: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribePlanStrip, planStripEntries, planStripEntries)
  const [label, setLabel] = useState<PlanStripLabel | null>(null)
  const shownKey = useRef(key)
  useEffect(() => {
    if (shownKey.current !== key) {
      releasePlanStrip(shownKey.current, instance)
      shownKey.current = key
    }
    const claim = claimPlanStrip(key, line, instance)
    if (claim === 'held') {
      // Keep the filled line until its hold ends. A label that is not the
      // delivered line is stale and clears now.
      const delivered = snapshot.get(key)?.line
      setLabel(current => (current?.key === key && current.line === delivered ? current : null))
      return
    }
    if (claim === 'other') {
      setLabel(current => (current?.key === key ? null : current))
      return
    }
    if (claim === 'delivered') return
    // Clear first: the next step can carry the same words, and an unchanged
    // label would not announce again.
    setLabel(null)
    const timer = setTimeout(() => {
      setLabel({ key, line })
      deliverPlanStrip(key, line, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another strip claims, releases, or
    // delivers, and when a hold ends, so a remaining strip picks the
    // newest line up.
  }, [key, line, instance, snapshot])
  useEffect(() => () => releasePlanStrip(shownKey.current, instance), [instance])
  const current = planStripLabelFor(label, key)
  if (current !== label) setLabel(current)
  return current?.line ?? ''
}
