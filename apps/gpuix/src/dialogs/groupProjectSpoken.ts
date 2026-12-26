// What a screen reader hears in the New group project sheet
// (`GroupProject.tsx`). Scanning, the selection helper, the empty and
// already-a-project lines, and the add-folder and create errors land as
// plain labels, and Add only swaps its button to a busy state, so each
// speaks here. Errors speak word for word from the same values the sheet
// renders, ahead of the settled line. The group name is pinned at press,
// so editing the name field mid-flight cannot rename the action. Success
// closes the sheet, so the busy line is its last word.
export function groupProjectSpoken(input: {
  busyName: string
  error: string
  addError: string
  scanning: string
  settled: string
}): string {
  const line = input.busyName.trim()
    ? `Adding ${input.busyName.trim()}`
    : input.error.trim()
      ? input.error.trim()
      : input.addError.trim()
        ? input.addError.trim()
        : input.scanning.trim()
          ? input.scanning.trim()
          : input.settled.trim()
  const clean = line.replace(/…$/, '')
  if (!clean) return ''
  return /[.!?]$/.test(clean) ? clean : `${clean}.`
}
