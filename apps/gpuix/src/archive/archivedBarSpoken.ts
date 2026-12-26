// What a screen reader hears while the archived thread bar works
// (`ArchivedBar.tsx`). Unarchive only swapped the button to a busy
// spinner, so bringing the thread back speaks here with the title
// pinned at press. Failure already speaks once through the toast
// announcer and success swaps the bar for the composer, so this
// stays quiet idle and after the result to avoid saying either twice.
export function archivedBarSpoken(restoringTitle: string | null): string {
  return restoringTitle ? `Bringing ${restoringTitle} back.` : ''
}
