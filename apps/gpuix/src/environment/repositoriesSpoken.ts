/** Spoken repository scan results in the environment panel. A closed menu and a failed scan stay silent. */
export function repositoriesSpoken(input: {
  open: boolean
  busy: boolean
  failed: boolean
  found: number | null
  truncated: boolean
  emptyText: string
  limitText: string
}): string {
  if (!input.open || input.failed) return ''
  if (input.busy) return 'Finding repositories.'
  if (input.found === null) return ''
  const limit = input.truncated ? ` ${input.limitText}.` : ''
  if (input.found === 0) return `${input.emptyText}.${limit}`
  const count = input.found === 1 ? '1 repository found.' : `${input.found} repositories found.`
  return `${count}${limit}`
}
