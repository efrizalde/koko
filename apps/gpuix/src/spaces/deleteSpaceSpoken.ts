/** The Delete space dialog closes at press, so its progress needs a mounted spoken line. */
export function deleteSpaceSpoken(deletingName: string | null): string {
  return deletingName ? `Deleting ${deletingName}.` : ''
}

/**
 * Whether a finished delete may move the active space to where its projects went.
 * A switch during the call wins: the reader already chose another space, so the
 * completion must not yank them back. The stale-saved fallback still moves,
 * because no switch happened and the generation is unchanged. Switching back
 * to the deleted space, or already sitting on the move target, also moves.
 */
export function shouldMoveAfterDeleteSpace(input: {
  wasActive: boolean
  pressGeneration: number
  currentGeneration: number
  currentSpaceId: string | null
  pinnedId: string
  movedTo: string
}): boolean {
  if (input.currentSpaceId === input.pinnedId) return true
  if (!input.wasActive) return false
  return input.currentGeneration === input.pressGeneration || input.currentSpaceId === input.movedTo
}
