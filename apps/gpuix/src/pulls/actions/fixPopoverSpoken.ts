// What a screen reader hears from the Fix with agent popover (#37).
// Sending pins the job and conversation at press, since the popover
// closes on success and the busy button spinner is decorative. The
// blocked and failure lines are the visible labels word for word.
// Idle stays silent.
export function fixPopoverSpoken(state: {
  sending: string | null
  error: string | null
  blocked: boolean
}): string {
  const line = state.error ?? state.sending ?? (state.blocked ? 'That conversation is busy. Choose another or wait for it to finish.' : '')
  const trimmed = line.trim()
  if (!trimmed) return ''
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}
