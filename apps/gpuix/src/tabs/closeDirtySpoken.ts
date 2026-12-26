// Spoken results for the unsaved-file close dialog: the busy confirm only swaps its label and a
// failed save only rewrites the description, so one polite live region names both. The notice
// that opened the dialog stays browsable, so idle is silent even when a failure brought it up.
export function closeDirtySpoken({ busy, result }: { busy: { name: string; overwrite: boolean } | null; result: string | null }): string {
  const landed = result?.trim()
  if (landed) return /[.!?]$/.test(landed) ? landed : `${landed}.`
  if (busy) return busy.overwrite ? `Overwriting ${busy.name} with your edits.` : `Saving ${busy.name}.`
  return ''
}
