// Stepping between user turns with a bound chord: the target prompt id, or null at either end
// so the key passes through untouched instead of being swallowed.
export function stepTurn(ids: readonly string[], activeId: string | null, direction: -1 | 1): string | null {
  if (!ids.length) return null
  const at = activeId ? ids.indexOf(activeId) : -1
  if (at < 0) return direction < 0 ? ids[ids.length - 1]! : ids[0]!
  return ids[at + direction] ?? null
}
