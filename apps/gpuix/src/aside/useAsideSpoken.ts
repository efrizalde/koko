// The spoken label for one side-question stack (`asideSpoken.ts`): empty
// until this stack claims the oldest undelivered answered line and the fill
// lands, empty in every other pane showing the same thread. The label is
// keyed to its card and consumed when that card leaves the stack, so
// switching away and back cannot speak a delivered line again. Delivery
// holds the filled label before the queue advances. A next line with the
// same words then clears first, so it still speaks.
import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { asideAnsweredLine, asideSpokenEntries, asideSpokenHead, claimAsideSpoken, deliverAsideSpoken, releaseAsideSpoken, subscribeAsideSpoken } from './asideSpoken.ts'
import type { Aside } from './store.ts'

interface AsideLabel { id: string; line: string }

export function useAsideSpoken(asides: readonly Aside[]): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeAsideSpoken, asideSpokenEntries, asideSpokenEntries)
  const [label, setLabel] = useState<AsideLabel | null>(null)
  const claimed = useRef<string | null>(null)
  const cards = asides
    .filter((aside): aside is Extract<Aside, { state: 'answered' }> => aside.state === 'answered')
    .map(aside => ({ id: aside.id, line: asideAnsweredLine(aside.running) }))
  const head = asideSpokenHead(cards)
  const headId = head?.id ?? null
  const headLine = head?.line ?? ''
  const labelId = label?.id ?? null
  const labelLive = labelId !== null && cards.some(card => card.id === labelId)
  useEffect(() => {
    if (claimed.current && claimed.current !== headId) {
      releaseAsideSpoken(claimed.current, instance)
      claimed.current = null
    }
    if (!headId) {
      if (!labelLive) setLabel(null)
      return
    }
    const claim = claimAsideSpoken(headId, headLine, instance)
    if (claim !== 'pending') {
      if (!labelLive) setLabel(null)
      return
    }
    claimed.current = headId
    // Clear a previous line first: the next card often speaks the same
    // words, and an unchanged label would not announce again.
    setLabel(current => (current?.id === headId ? current : null))
    const timer = setTimeout(() => {
      setLabel({ id: headId, line: headLine })
      deliverAsideSpoken(headId, headLine, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another stack claims, releases, or
    // delivers, so a remaining stack picks the line up.
  }, [headId, headLine, instance, snapshot, labelLive])
  useEffect(() => () => {
    if (claimed.current) releaseAsideSpoken(claimed.current, instance)
  }, [instance])
  return labelLive ? label!.line : ''
}
