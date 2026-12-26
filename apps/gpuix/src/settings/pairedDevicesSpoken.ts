/**
 * Spoken summary for the Paired devices list. The Working row already
 * names the first load, and a failed load with no rows speaks through
 * its alert, so both stay silent here. The settled line names the
 * paired devices on screen, with revoked ones named only while the
 * revoked disclosure stands. The list polls, so pairing or revoking
 * re-announces only when a count changes.
 */
export const PAIRED_EMPTY_TITLE = 'No devices yet'
export const PAIRED_EMPTY_BODY = 'Devices you pair show up here.'
export const PAIRED_OFFLINE_TITLE = 'Not connected'
export const PAIRED_OFFLINE_BODY = 'Connect to this machine to see and manage the devices paired with it.'

export function pairedDevicesSpoken(input: {
  offline: boolean
  loaded: boolean
  failed: boolean
  active: number
  revoked: number
}): string {
  if (input.offline) return `${PAIRED_OFFLINE_TITLE}. ${PAIRED_OFFLINE_BODY}`
  if (!input.loaded) return ''
  if (input.failed && input.active + input.revoked === 0) return ''
  if (input.active === 0 && input.revoked === 0) return `${PAIRED_EMPTY_TITLE}. ${PAIRED_EMPTY_BODY}`
  const revoked = input.revoked ? `, ${input.revoked} revoked` : ''
  if (input.active === 0) return `No active devices${revoked}.`
  return `Your devices ready. ${input.active} paired ${input.active === 1 ? 'device' : 'devices'}${revoked}.`
}
