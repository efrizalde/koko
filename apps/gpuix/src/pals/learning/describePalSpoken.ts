// What a screen reader hears while Describe your Pal works.
// The write button only gains a spinner, the preview and error appear
// as plain text, and applying swaps the button for a plain line, so
// each result speaks here once. Idle stays quiet.
export function describePalSpoken(state: { busy: boolean; draftName: string | null; error: string; applied: boolean }): string {
  if (state.error) return state.error
  if (state.busy) return 'Writing a draft.'
  if (state.applied) return 'Draft applied. Change anything below.'
  if (state.draftName) return `Draft ready: ${state.draftName}.`
  return ''
}
