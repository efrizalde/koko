// Spoken results for the Usage dialogs: busy buttons and plain result labels land
// silently, so one polite live region per dialog names them. Rows stay browsable.
const sentence = (value: string | null): string => {
  const text = value?.trim()
  if (!text) return ''
  return /[.!?]$/.test(text) ? text : `${text}.`
}

export function redeemSpoken({ accountName, using, answer }: { accountName: string; using: string | null; answer: string | null }): string {
  if (answer) return sentence(answer)
  if (using) return `Using a reset credit for ${accountName} on the ${using} window.`
  return ''
}

export function pricingSpoken({ loading, busy, error, result }: { loading: boolean; busy: boolean; error: string | null; result: string | null }): string {
  if (error) return sentence(error)
  if (busy) return 'Saving model prices.'
  if (result) return sentence(result)
  if (loading) return 'Loading model prices.'
  return ''
}

export function quotaSpoken({ loading, action, error, result, health }: {
  loading: boolean
  action: { kind: 'saving' | 'removing'; name: string } | null
  error: string | null
  result: string | null
  health: string | null
}): string {
  if (error) return sentence(error)
  if (action) return action.kind === 'saving' ? `Saving quota source ${action.name}.` : `Removing quota source ${action.name}.`
  if (result && health) return `${sentence(result)} ${sentence(health)}`
  if (result) return sentence(result)
  if (health) return sentence(health)
  if (loading) return 'Loading quota sources.'
  return ''
}
