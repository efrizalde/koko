// Spoken results for the Edit from here dialog: the busy confirm and the failure line land as plain
// labels, so one polite live region names them. Choice details stay browsable.
export function editFromHereSpoken({ busy, error }: { busy: 'keep' | 'revert' | null; error: string | null }): string {
  const failure = error?.trim()
  if (failure) return /[.!?]$/.test(failure) ? failure : `${failure}.`
  if (busy === 'revert') return 'Rewinding and restoring files.'
  if (busy === 'keep') return 'Rewinding the conversation.'
  return ''
}
