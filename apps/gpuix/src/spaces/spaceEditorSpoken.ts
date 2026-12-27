// What a screen reader hears in the Space editor (`SpaceEditor.tsx`).
// Uploading only spun the image well, creating and saving only disabled
// the primary button, and the image and save errors landed as plain
// labels, so each speaks here. File and space names are pinned when the
// action starts, so editing the draft mid-flight cannot rename it.
// Errors speak word for word from the same value the editor renders.
// Success closes the editor, so the busy line is its last word; an
// uploaded image stays in the editor and names itself once it lands.
export type SpaceEditorAction =
  | { kind: 'uploading'; name: string }
  | { kind: 'uploaded'; name: string }
  | { kind: 'creating'; name: string }
  | { kind: 'saving'; name: string }

export function spaceEditorSpoken(input: {
  error: string
  action: SpaceEditorAction | null
}): string {
  const line = input.error.trim()
    ? input.error.trim()
    : input.action?.kind === 'uploading'
      ? `Uploading ${input.action.name}`
      : input.action?.kind === 'uploaded'
        ? `${input.action.name} uploaded`
        : input.action?.kind === 'creating'
          ? `Creating the ${input.action.name} space`
          : input.action?.kind === 'saving'
            ? `Saving the ${input.action.name} space`
            : ''
  if (!line) return ''
  return /[.!?]$/.test(line) ? line : `${line}.`
}
