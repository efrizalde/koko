// Spoken line for the Koko update row in Settings, About. Checking,
// downloading, waiting, and installing swap the button label in silence,
// and the settled status line under the version is plain text with no
// live role, so pressing Check for updates announced nothing. Progress
// percent stays out, so download ticks cannot re-announce. A failure
// keeps its error toast as the single spoken source, so the error phase
// stays silent here. The announcement card carries no live role, so the
// settled line speaking here does not double it.
export function appUpdateSpoken(input: {
  phase: string
  waiting: boolean
  downloading: boolean
  status: string | null
}): string {
  if (input.waiting) return 'Waiting for work to finish before installing the update.'
  if (input.phase === 'checking') return 'Checking for updates.'
  if (input.phase === 'installing') return 'Installing the update.'
  if (input.downloading) return 'Downloading the update.'
  if (input.phase === 'error') return ''
  return input.status ?? ''
}
