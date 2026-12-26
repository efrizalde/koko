// Spoken line for a failed appearance save in Settings, Appearance.
// Picking a theme, changing window material, and picking a composer
// shape write their failure into a plain red line with no live role
// and no toast, so the failure announced nothing. A save that works
// shows in the app itself, so only the error speaks here.
export function appearanceErrorSpoken(error: string): string {
  const line = error.trim()
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
