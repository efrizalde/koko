/** The Delete space dialog closes at press, so its progress needs a mounted spoken line. */
export function deleteSpaceSpoken(deletingName: string | null): string {
  return deletingName ? `Deleting ${deletingName}.` : ''
}
