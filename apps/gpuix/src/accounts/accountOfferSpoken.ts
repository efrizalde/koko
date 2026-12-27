// What a screen reader hears from the account offer card on opening
// (`OfferCard.tsx`). The card was its own status region labelled with the
// title only, so the body, the accounts it names, and the choices never
// spoke, and hiding it behind a dialog or Settings could speak the title
// again on return. One polite live region outside the card's exit now
// mounts empty and fills after a beat with the whole offer, once per
// offer and situation.
//
// Delivery is remembered here, not in the card: the surface unmounts
// while onboarding, the intro, or a lost connection owns the window, and
// a delivered offer must stay silent when it returns. An offer answered
// before the fill never speaks. Updated words for the same situation,
// such as a machine name resolving, speak again. A filled line holds
// before the next offer can clear it, so answering one card quickly
// cannot cut its announcement off with the next.
import type { Offer } from './offers.ts'

export function accountOfferKey(offer: Pick<Offer, 'id' | 'fingerprint'>): string {
  return JSON.stringify([offer.id, offer.fingerprint])
}

const sentence = (line: string) => (/[.!?]$/.test(line.trim()) ? line.trim() : `${line.trim()}.`)

/** The offer's own words: title, body, the accounts shown, and the choices. */
export function accountOfferSpokenLine(input: {
  title: string
  body?: string
  accounts: readonly string[]
  moreAccounts: number
  choices: readonly string[]
}): string {
  const parts = [sentence(input.title)]
  if (input.body?.trim()) parts.push(sentence(input.body))
  if (input.accounts.length) {
    const more = input.moreAccounts > 0 ? `, and ${input.moreAccounts} more` : ''
    parts.push(`Accounts: ${input.accounts.join(', ')}${more}.`)
  }
  if (input.choices.length) parts.push(`Choices: ${input.choices.join(', ')}.`)
  return parts.join(' ')
}

interface AccountOfferEntry {
  line: string
  delivered: boolean
  answered: boolean
}

const MAX_ENTRIES = 64
const entries = new Map<string, AccountOfferEntry>()
let lastDeliveredAt = 0

function remember(key: string, entry: AccountOfferEntry): void {
  entries.delete(key)
  entries.set(key, entry)
  while (entries.size > MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
}

/** How long before this line may fill, or null when it must stay silent. */
export function accountOfferSpokenDelay(key: string, line: string, now = Date.now()): number | null {
  const entry = entries.get(key)
  if (entry?.answered) return null
  if (entry?.delivered && entry.line === line) return null
  return Math.max(50, lastDeliveredAt + 600 - now)
}

export function deliverAccountOfferSpoken(key: string, line: string, now = Date.now()): void {
  if (entries.get(key)?.answered) return
  remember(key, { line, delivered: true, answered: false })
  lastDeliveredAt = now
}

/** Answering before the fill silences the offer for this situation. */
export function answerAccountOfferSpoken(key: string): void {
  const entry = entries.get(key)
  remember(key, { line: entry?.line ?? '', delivered: entry?.delivered ?? false, answered: true })
}

export function resetAccountOfferSpoken(): void {
  entries.clear()
  lastDeliveredAt = 0
}
