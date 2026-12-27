// The spoken label for one secret request card (`secretRequestSpoken.ts`):
// empty until this card claims the current line and the fill lands, empty
// in every other pane showing the same thread. The label is keyed to its
// attempt, so a new line clears the old one first and a delivered line
// cannot speak again when the card returns.
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import {
  claimSecretRequestSpoken,
  deliverSecretRequestSpoken,
  releaseSecretRequestSpoken,
  secretRequestSpokenEntries,
  subscribeSecretRequestSpoken,
} from './secretRequestSpoken.ts'

interface SecretRequestLabel { attempt: number; line: string }

export function useSecretRequestSpoken(approvalId: string): string {
  const instance = useId()
  const snapshot = useSyncExternalStore(subscribeSecretRequestSpoken, secretRequestSpokenEntries, secretRequestSpokenEntries)
  const [label, setLabel] = useState<SecretRequestLabel | null>(null)
  const entry = snapshot.get(approvalId)
  const attempt = entry?.attempt ?? null
  useEffect(() => {
    const current = secretRequestSpokenEntries().get(approvalId)
    if (!current) {
      setLabel(null)
      return
    }
    if (claimSecretRequestSpoken(approvalId, instance) !== 'pending') return
    // Clear a previous line first: a repeat failure speaks the same words,
    // and an unchanged label would not announce again.
    setLabel(previous => (previous?.attempt === current.attempt ? previous : null))
    const timer = setTimeout(() => {
      setLabel({ attempt: current.attempt, line: current.line })
      deliverSecretRequestSpoken(approvalId, current.attempt, instance)
    }, 50)
    return () => clearTimeout(timer)
    // The snapshot re-runs this when another card claims, releases, or
    // delivers, so a remaining card picks the line up.
  }, [approvalId, attempt, instance, snapshot])
  useEffect(() => () => releaseSecretRequestSpoken(approvalId, instance), [approvalId, instance])
  return entry && label?.attempt === entry.attempt ? label.line : ''
}
