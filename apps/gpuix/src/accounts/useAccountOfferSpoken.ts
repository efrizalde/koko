// The spoken label for the account offer card (`accountOfferSpoken.ts`):
// empty until the card is shown and the fill lands, empty while a dialog
// or Settings hides it, and empty after answering. Hiding before the
// fill keeps the line pending for the return; hiding after delivery
// clears the label so the return stays silent.
import { useEffect, useState } from 'react'
import { accountOfferSpokenDelay, deliverAccountOfferSpoken } from './accountOfferSpoken.ts'

interface AccountOfferLabel { key: string; line: string }

export function useAccountOfferSpoken(key: string, line: string, shown: boolean): string {
  const [label, setLabel] = useState<AccountOfferLabel | null>(null)
  useEffect(() => {
    const delay = shown && key && line ? accountOfferSpokenDelay(key, line) : null
    if (delay === null) {
      setLabel(null)
      return
    }
    // Clear a previous offer first: the next card can speak the same
    // words, and an unchanged label would not announce again.
    setLabel(null)
    const timer = setTimeout(() => {
      setLabel({ key, line })
      deliverAccountOfferSpoken(key, line)
    }, delay)
    return () => clearTimeout(timer)
  }, [key, line, shown])
  return shown && label?.key === key && label.line === line ? label.line : ''
}
