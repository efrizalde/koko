// What a screen reader hears from Settings, Keyboard (`Keyboard.tsx`). The
// command and built-in lists swap under the search field as the query
// changes, and press-to-find swaps them again per chord; none of that
// reaches a reader on its own. Browsing with no query stays silent, since
// the rows themselves are the announcement then.
export function keyboardSpoken(state: {
  query: string
  commands: number
  builtins: number
  finding: boolean
  foundChord: string | null
  ownerLabels: readonly string[]
  builtinLabels: readonly string[]
  findNote: string | null
}): string {
  if (state.findNote) return state.findNote
  if (state.finding && !state.foundChord) return 'Press a chord to see what it does. Escape stops; nothing is changed.'
  if (state.foundChord) {
    const owners = [...state.ownerLabels, ...state.builtinLabels.map((label) => `built-in ${label}`)]
    if (!owners.length) return `${state.foundChord} is unassigned. No command or built-in shortcut uses this chord, so it is free to record.`
    return `${state.foundChord} runs ${owners.join(', ')}. Press another chord, or Escape to stop.`
  }
  if (!state.query.trim()) return ''
  const total = state.commands + state.builtins
  if (!total) return `No shortcuts match “${state.query}”.`
  return `${total} ${total === 1 ? 'shortcut matches' : 'shortcuts match'}: ${state.commands} bindable, ${state.builtins} built-in.`
}
