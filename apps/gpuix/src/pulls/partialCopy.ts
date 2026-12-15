/** The row above a pull request list when some projects or repositories did not list: which ones, and whether the rest are shown. */
export function partialCopy(names: readonly string[], anyLoaded: boolean, advice?: string): { title: string; body: string } {
  const list = names.slice(0, 3).join(', ') + (names.length > 3 ? ` and ${names.length - 3} more` : '')
  const next = advice ?? (anyLoaded ? 'The rest are listed below.' : 'Try again in a moment.')
  return {
    title: anyLoaded ? 'Some pull requests didn’t load' : 'Pull requests didn’t load',
    body: `Couldn’t read ${list}. ${next}`,
  }
}
