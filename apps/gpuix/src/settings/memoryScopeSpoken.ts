export const MEMORY_UNSUPPORTED = 'Saved memories need a newer Koko on this machine.'
export const MEMORY_NOTHING_SAVED = 'Nothing saved yet.'

/**
 * What a screen reader hears for the Memory scope summary. The loading,
 * unsupported, and empty lines and the scope row description are plain
 * text with no live role, so the scopes landing, switching scope, and
 * the entry count changing all swapped in silence. The settled line is
 * the scope name plus the visible row description word for word, passed
 * in from the row so speech and screen cannot drift. Searching the
 * entries below keeps its own announcer, a different fact.
 */
export function memoryScopeSpoken(state: {
  loaded: boolean
  unsupported: boolean
  name: string | null
  description: string | null
}): string {
  if (state.unsupported) return MEMORY_UNSUPPORTED
  if (!state.loaded) return 'Reading memories.'
  if (!state.name || !state.description) return MEMORY_NOTHING_SAVED
  return `${state.name}. ${state.description}`
}
