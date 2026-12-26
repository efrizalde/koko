// What a screen reader hears in the New project dialog (`NewProject.tsx`).
// Create only spun its button and disabled the folder choices while it
// ran, so creating speaks here by the main folder name pinned at press.
// A failure keeps the dialog error alert as its single spoken source,
// and success opens the Folders editor or closes, so the busy line is
// this dialog's last word. Idle stays silent, the folder choices and
// the unsupported note stay browsable.
export function newProjectSpoken(input: { creating: string | null }): string {
  return input.creating ? `Creating the ${input.creating} project.` : ''
}
