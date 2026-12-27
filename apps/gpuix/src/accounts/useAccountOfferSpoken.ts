// The spoken label for the account offer card (`accountOfferSpoken.ts`):
// empty until the card is shown and the fill lands. A filled line then
// stays for the hold across answering, hiding behind a dialog or
// Settings, the next offer, and updated words, and clears before the
// next fill. Hiding before the fill keeps the line pending for the
// return, and a delivered offer stays silent when it returns.
import { useEffect, useState } from 'react'
import {
  ACCOUNT_OFFER_SPOKEN_HOLD_MS,
  accountOfferSpokenDelay,
  accountOfferSpokenHoldRemaining,
  deliverAccountOfferSpoken,
} from './accountOfferSpoken.ts'

interface AccountOfferLabel { key: string; line: string }

export function useAccountOfferSpoken(key: string, line: string, shown: boolean): string {
  const [label, setLabel] = useState<AccountOfferLabel | null>(null)
  useEffect(() => {
    const timers: ReturnType<typeof setTimeout>[] = []
    const clearLabel = (filled: AccountOfferLabel) => {
      setLabel((current) => (current?.key === filled.key && current.line === filled.line ? null : current))
    }
    const hold = label ? accountOfferSpokenHoldRemaining() : 0
    if (label && hold > 0) {
      // The filled line keeps the live region until its hold ends,
      // whatever the card does meanwhile.
      timers.push(setTimeout(() => clearLabel(label), hold))
    } else if (label) {
      setLabel(null)
    }
    const delay = shown && key && line ? accountOfferSpokenDelay(key, line) : null
    if (delay !== null) {
      timers.push(setTimeout(() => {
        const filled = { key, line }
        const now = Date.now()
        setLabel(filled)
        deliverAccountOfferSpoken(key, line, now)
        timers.push(setTimeout(() => clearLabel(filled), ACCOUNT_OFFER_SPOKEN_HOLD_MS))
      }, delay))
    }
    return () => { for (const timer of timers) clearTimeout(timer) }
    // The label is read as the filled line to retain, not a trigger:
    // filling and clearing it must not reschedule the pending line.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, line, shown])
  return label?.line ?? ''
}
