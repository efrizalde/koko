// A suggested command inserted at a terminal prompt without running it (#104).
// The insert path types the line into the pty from outside the terminal
// component, so the marker lives here: the terminal that holds the suggestion
// shows a bar naming it as a suggestion until the person edits the line or
// runs it. Nothing here sends input; it only remembers what was inserted.
const inserted = new Map<string, string>()
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

/** Remember that `text` now sits un-run at `terminalId`'s prompt, replacing any earlier suggestion there. */
export function noteInsertedSuggestion(terminalId: string, text: string): void {
  inserted.set(terminalId, text)
  notify()
}

/** The un-run suggestion at `terminalId`'s prompt, if one is still marked. */
export function suggestionFor(terminalId: string): string | null {
  return inserted.get(terminalId) ?? null
}

/** Drop the marker: the line was edited, run, pasted over, or the terminal exited. */
export function clearSuggestion(terminalId: string): void {
  if (inserted.delete(terminalId)) notify()
}

/** Called after any note or clear; returns the unsubscribe. */
export function onSuggestionChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Keys that only move the caret along the line: the suggestion is untouched,
// so its marker stays. Everything else that reaches the shell (typing,
// backspace, Tab completion, history recall, Enter, Ctrl-C) edits or runs
// the line, and the marker goes with it.
const CARET_KEYS = new Set(['left', 'right', 'home', 'end', 'pageup', 'pagedown'])

/** Whether a key press that sends input to the shell edits or runs the line, ending the suggestion marker. */
export function keyEndsSuggestion(event: { key?: string; modifiers?: { ctrl?: boolean; alt?: boolean } }): boolean {
  const key = event.key ?? ''
  if (CARET_KEYS.has(key)) return false
  // Ctrl-A and Ctrl-E move to the start or end of the line, Ctrl-B and Ctrl-F one character.
  if (event.modifiers?.ctrl && !event.modifiers.alt && (key === 'a' || key === 'e' || key === 'b' || key === 'f')) return false
  return true
}
