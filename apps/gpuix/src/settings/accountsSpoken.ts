// Spoken line for Settings, Accounts. The loading skeleton carries a
// status role with no name, and the account list, the outdated machines
// card, and the empty page swap in in silence, so opening the page
// announced nothing. Counts only: usage and standing changes under a
// standing list keep the same label, so polls cannot re-announce.
// Offer cards keep their own status role and title, a different fact.
export function accountsSpoken(input: {
  loading: boolean
  accounts: number
  agentsWithoutAccount: number
  outdated: readonly string[]
}): string {
  if (input.loading) return 'Loading accounts.'
  if (input.accounts === 0 && input.agentsWithoutAccount === 0) {
    if (input.outdated.length > 0) return input.outdated.map((label) => `${label}.`).join(' ')
    return 'No accounts yet.'
  }
  const parts: string[] = []
  if (input.accounts > 0) parts.push(input.accounts === 1 ? '1 account.' : `${input.accounts} accounts.`)
  if (input.agentsWithoutAccount > 0) {
    parts.push(input.agentsWithoutAccount === 1
      ? '1 agent without an account.'
      : `${input.agentsWithoutAccount} agents without an account.`)
  }
  return parts.join(' ')
}
