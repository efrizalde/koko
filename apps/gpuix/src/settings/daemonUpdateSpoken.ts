import type { DaemonUpdate } from '../../../../packages/koko-client/src/types.ts'

const sentence = (text: string): string => {
  const trimmed = text.trim().replace(/…$/, '')
  return !trimmed || /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`
}

/**
 * Spoken result for the remote daemon update row. The error line and the
 * button swap are plain text with no live role and no toast, so the
 * announcer is their single spoken source. A local daemon stays silent:
 * its line is static. Download percent stays out, so progress cannot
 * re-announce. Not checked yet stays silent, so opening the page is quiet.
 */
export function daemonUpdateSpoken(input: {
  local: boolean
  busy: boolean
  error: string
  loading: boolean
  status: Pick<DaemonUpdate, 'status' | 'message' | 'latest_version'> | null
}): string {
  if (input.local) return ''
  if (input.error) return sentence(input.error)
  const status = input.status
  if (input.busy) {
    return status?.status === 'available' && status.latest_version
      ? `Updating the daemon to ${status.latest_version}.`
      : 'Checking the daemon for updates.'
  }
  if (!status) return input.loading ? 'Reading daemon update status.' : ''
  // A re-read keeps the old status on screen; stay quiet until the new one lands.
  if (input.loading) return ''
  switch (status.status) {
    case 'not_checked': return ''
    case 'checking': return 'Checking the daemon for updates.'
    case 'current': return 'The daemon is up to date.'
    case 'available':
      return status.latest_version ? `Daemon update ${status.latest_version} is available.` : 'A daemon update is available.'
    case 'waiting':
    case 'updating':
    case 'restarting':
    case 'unsupported':
    case 'failed':
      return sentence(status.message)
  }
}
