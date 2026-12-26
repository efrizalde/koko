// What a screen reader hears while the avatar picker reads an image.
// The upload button only gains a spinner, success only swaps the preview,
// and failure appears as plain text, so each result speaks here once.
// Idle stays quiet.
export function avatarPickerSpoken(state: { busy: boolean; error: string; pickedName: string | null }): string {
  if (state.error) return state.error
  if (state.busy) return 'Reading avatar image.'
  if (state.pickedName) return `Avatar image ready: ${state.pickedName}.`
  return ''
}
