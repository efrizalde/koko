// What a screen reader hears in the Pal group dialogs (`CreateGroup.tsx`).
// Create only spun its button, and its validation problems and failure
// line are plain text with no live role, so all three landed in silence.
// Creating speaks by the group name pinned at press, a failure speaks
// word for word as shown, and validation speaks the problems shown
// after a create press. Success opens the group chat, so the busy line
// is this dialog's last word. Delete only spun its button too; its
// success and failure already speak once through the toast announcer,
// so deleting is the only line added there. Idle stays silent.
const sentence = (line: string) => (/[.!?]$/.test(line) ? line : `${line}.`)

export function createGroupSpoken(input: {
  creating: string | null
  error: string
  problems: readonly string[]
}): string {
  if (input.creating) return `Creating the ${input.creating} group.`
  if (input.error) return sentence(input.error)
  return input.problems.map(sentence).join(' ')
}

export function deleteGroupSpoken(input: { deleting: string | null }): string {
  return input.deleting ? `Deleting ${input.deleting}.` : ''
}
