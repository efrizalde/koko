// What a screen reader hears while the archived thread bar works
// (`ArchivedBar.tsx`). Unarchive only swapped the button to a busy
// spinner, so bringing the thread back speaks here with the title
// pinned at press. Failure already speaks once through the toast
// announcer and success swaps the bar for the composer, so this
// stays quiet idle and after the result to avoid saying either twice.
//
// The bar stays mounted when the shown thread switches, so restores
// are keyed by thread and machine. Busy and spoken state only match
// the thread on screen, and another archived thread stays usable
// while a restore runs elsewhere.
export function archivedBarRestoreKey(threadId: string, machineId?: string): string {
  return `${machineId ?? ''}\0${threadId}`
}

export function archivedBarSpoken(restoring: ReadonlyMap<string, string>, key: string): string {
  const title = restoring.get(key)
  return title ? `Bringing ${title} back.` : ''
}
