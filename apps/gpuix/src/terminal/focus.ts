// Whether any terminal holds keyboard focus. Window shortcuts that collide with terminal
// input (⌃1–⌃9 are control bytes for the PTY) stand down while one does.
let focused = 0

/** A terminal gained (`true`) or lost (`false`) focus. Callers pair them. */
export function noteTerminalFocus(gained: boolean) {
  focused = Math.max(0, focused + (gained ? 1 : -1))
}

export const terminalHasFocus = () => focused > 0

// Focus return for a terminal surface (#771): each mounted screen registers
// how to take the keyboard back, and the last one to hold focus is remembered
// so a sidebar row press can tell which terminal it is about to blur.
const focusers = new Map<string, () => void>()
let last: { id: string; threadId: string | null } | null = null

export function registerTerminalFocus(terminalId: string, focus: () => void): () => void {
  focusers.set(terminalId, focus)
  return () => { if (focusers.get(terminalId) === focus) focusers.delete(terminalId) }
}

export function focusTerminal(terminalId: string): boolean {
  const focus = focusers.get(terminalId)
  if (!focus) return false
  focus()
  return true
}

/** The terminal that most recently held focus, and the thread it belongs to. */
export function noteTerminalFocused(terminalId: string, threadId: string | null) {
  last = { id: terminalId, threadId }
}

export const lastFocusedTerminal = () => last
