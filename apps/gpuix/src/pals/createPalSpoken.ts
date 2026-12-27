// What a screen reader hears in the New Pal dialog (`CreatePal.tsx`).
// Create only swaps its button to a busy state, the blockers land as
// plain labels beside their fields, and a failed create lands as a
// plain label in the footer, so each speaks here. Creating names the
// Pal pinned at press, so editing the name mid-flight cannot rename
// the action. Blockers speak only after a press of Create, in the
// order the form shows them, and the over-limit lines stay stable
// without their character counts, so typing past a limit cannot
// re-announce on every keystroke. The failure speaks word for word
// from the same value the footer renders. Success closes the dialog
// and opens the Pal, so the busy line is its last word.
export function createPalSpoken(input: {
  creatingName: string | null
  attempted: boolean
  modelMissing: boolean
  problems: { name?: string; description?: string; soul?: string }
  error: string
}): string {
  if (input.creatingName !== null) {
    const name = input.creatingName.trim()
    return name ? `Creating ${name}.` : 'Creating the Pal.'
  }
  if (input.attempted) {
    const blockers: string[] = []
    if (input.modelMissing) blockers.push('Choose a model for this Pal before creating it')
    if (input.problems.name) blockers.push(input.problems.name === 'Add a name' ? 'Add a name' : 'Name is too long')
    if (input.problems.description) blockers.push('Introduction is too long')
    if (input.problems.soul) blockers.push('Personality is too long')
    if (blockers.length > 0) return `${blockers.join('. ')}.`
  }
  const error = input.error.trim()
  if (!error) return ''
  return /[.!?]$/.test(error) ? error : `${error}.`
}
