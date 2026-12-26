// Spoken line for the Theme Studio sheet in Settings, Appearance.
// Saving, copying a share code, matching the background, reading a
// theme file, and pasting a theme that does not parse write their
// failure into a plain danger label with no live role and no toast,
// so the failure announced nothing. A pasted theme that does parse
// shows its detected format the same silent way. Success keeps its
// toast, so only the failure and the detected line speak here, with
// the failure first, matching what the sheet shows.
export function themeStudioSpoken(error: string, detected = ''): string {
  const line = (error.trim() || detected.trim())
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
