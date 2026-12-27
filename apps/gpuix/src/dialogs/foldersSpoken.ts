// What a screen reader hears in the Folders dialog (`Folders.tsx`).
// Checking picked folders, locating a folder, and saving only spun or
// disabled their buttons, and the reason Save is unavailable landed as a
// plain label, so the running action speaks here by the name pinned at
// press and the save blocker speaks word for word from the same value
// the dialog renders. A failure and the changed-in-another-window line
// keep their alerts as their single spoken source, and success closes
// the dialog, so the busy line is its last word. Idle stays silent, the
// folder rows stay browsable.
export function foldersSpoken(input: { action: string | null; blocker: string | null }): string {
  if (input.action) return input.action
  const blocker = input.blocker?.trim()
  if (!blocker) return ''
  return /[.!?]$/.test(blocker) ? blocker : `${blocker}.`
}
