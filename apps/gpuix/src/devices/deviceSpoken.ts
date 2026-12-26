// What the device picker says out loud (#37): the busy line while a search or
// open runs, then how many devices the settled list holds. Before any search
// and after a failure with no list it stays silent, since the problem line
// already speaks through its alert role. A warning beside a settled list
// keeps the count, the alert names the warning.

/** The visible empty line, spoken word for word. */
export const NO_DEVICES = 'No devices found on this host.'

export function deviceSpoken({ busy, count }: { busy: string; count: number | null }): string {
  if (busy) return busy.replace(/…$/, '.')
  if (count === null) return ''
  if (count === 0) return NO_DEVICES
  return count === 1 ? '1 device found.' : `${count} devices found.`
}
