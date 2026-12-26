// Identity for held pasted secrets (`Composer.tsx`). A store pins the queue
// head by id, so deleting its raw text cannot advance the queue or let a
// second key store underneath it. The value is never part of the identity
// passed between the form and its parent.
import type { SecretMatch } from './secretCatcher.ts'

export interface HeldSecret {
  id: number
  match: SecretMatch
  phase: 'detected' | 'name'
}

/** Relocate held keys after a text edit, keeping a storing head mounted. */
export function relocateHeldSecretQueue(
  queue: readonly HeldSecret[],
  relocated: readonly (SecretMatch | null | undefined)[],
  storingId: number | null,
): HeldSecret[] {
  return queue.flatMap((entry, index) => {
    const match = relocated[index]
    if (match) return [{ ...entry, match }]
    return entry.id === storingId ? [entry] : []
  })
}

/** Start a store only for the current name-form head, with none already running. */
export function beginHeldSecretStore(
  queue: readonly HeldSecret[],
  storingId: number | null,
  id: number,
): number | null {
  const head = queue[0]
  return storingId === null && head?.id === id && head.phase === 'name' ? id : null
}

/**
 * Settle only the pinned store. Success removes that head; failure leaves it
 * mounted with its error. A stale completion changes neither queue nor lock.
 */
export function settleHeldSecretStore(
  queue: readonly HeldSecret[],
  storingId: number | null,
  id: number,
  stored: boolean,
): { queue: HeldSecret[]; storingId: number | null; accepted: boolean } {
  const head = queue[0]
  if (storingId !== id || head?.id !== id || head.phase !== 'name') {
    return { queue: [...queue], storingId, accepted: false }
  }
  return {
    queue: stored ? queue.slice(1) : [...queue],
    storingId: null,
    accepted: true,
  }
}
