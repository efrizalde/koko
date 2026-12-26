// Spoken results for the Add to another machine sheet: the asking hint, the busy confirm, and the status
// line land as plain labels, so one polite live region names them. Plan, blocked, start, and failed lines
// already render as alerts and stay silent here. Sending sizes move every update and stay browsable.
export function provisionSpoken({ asking, adding, status }: {
  asking: string | null
  adding: { project: string; target: string } | null
  status: { phase: string; project: string; target: string; doneText: string } | null
}): string {
  if (status) {
    if (status.phase === 'failed' || status.phase === 'cancelled') return ''
    if (status.phase === 'done') {
      const done = status.doneText.trim()
      return /[.!?]$/.test(done) ? done : `${done}.`
    }
    return `Adding ${status.project} to ${status.target}.`
  }
  if (adding) return `Adding ${adding.project} to ${adding.target}.`
  if (asking) return `Asking ${asking} where it keeps projects.`
  return ''
}
