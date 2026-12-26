// Spoken line for a failed background action in Settings, Appearance.
// Importing an image and matching a theme to the backdrop write their
// failure into a plain status line with no live role and no toast, so
// the failure announced nothing. Success keeps its toast or the
// backdrop itself, so only the error speaks here.
export function backgroundErrorSpoken(error: string): string {
  const line = error.trim()
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
