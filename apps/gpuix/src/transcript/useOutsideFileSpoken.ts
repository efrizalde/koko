// The spoken label for the outside-file dialog (`outsideFileSpoken.ts`):
// empty until the question is shown and the fill lands. A filled line
// then stays for the hold across answering and the next question, and
// clears before the next fill. Answering or replacing the question
// before the fill cancels its timer, so it never speaks after the fact.
import { useEffect, useState } from 'react'
import {
  OUTSIDE_FILE_SPOKEN_HOLD_MS,
  deliverOutsideFileSpoken,
  outsideFileSpokenDelay,
  outsideFileSpokenHoldRemaining,
} from './outsideFileSpoken.ts'

interface OutsideFileLabel { key: number; line: string }

export function useOutsideFileSpoken(key: number, line: string, shown: boolean): string {
  const [label, setLabel] = useState<OutsideFileLabel | null>(null)
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = []
    const clearLabel = (filled: OutsideFileLabel) => {
      setLabel((current) => (current?.key === filled.key && current.line === filled.line ? null : current))
    }
    const hold = label ? outsideFileSpokenHoldRemaining() : 0
    if (label && hold > 0) {
      // The filled line keeps the live region until its hold ends,
      // whatever the dialog does meanwhile.
      timers.push(setTimeout(() => clearLabel(label), hold))
    } else if (label) {
      setLabel(null)
    }
    const delay = shown && key && line ? outsideFileSpokenDelay(key, line) : null
    if (delay !== null) {
      timers.push(setTimeout(() => {
        const filled = { key, line }
        const now = Date.now()
        setLabel(filled)
        deliverOutsideFileSpoken(key, line, now)
        timers.push(setTimeout(() => clearLabel(filled), OUTSIDE_FILE_SPOKEN_HOLD_MS))
      }, delay))
    }
    return () => { for (const timer of timers) clearTimeout(timer) }
    // The label is read as the filled line to retain, not a trigger:
    // filling and clearing it must not reschedule the pending line.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, line, shown])
  return label?.line ?? ''
}
