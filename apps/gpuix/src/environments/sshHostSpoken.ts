/** Spoken line for the saved SSH host suggestions under the machine field. Silent until suggestions show. */
export function sshHostSpoken(target: string, matches: number, showing: number): string {
  const query = target.trim()
  if (!query || showing === 0) return ''
  const noun = showing === 1 ? 'saved host' : 'saved hosts'
  const more = matches > showing ? ' More may be available.' : ''
  return `${showing} ${noun} showing matching ${query}.${more}`
}
