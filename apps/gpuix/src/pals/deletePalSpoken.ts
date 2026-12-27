// What a screen reader hears while the Delete Pal dialog works.
// The confirm button only swaps to a busy spinner, so deleting speaks
// here with the name pinned at press. Success and failure already
// speak once through the toast announcer, so this stays quiet idle
// and after the result to avoid saying either twice.
export function deletePalSpoken(deletingName: string | null): string {
  return deletingName ? `Deleting ${deletingName}.` : ''
}
