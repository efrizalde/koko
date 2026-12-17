// Re-opening the thread that is already open (#771): the click is how people
// re-orient, so focus returns to where opening the thread would put it
// instead of staying on the sidebar row (where `t` would open the tags field
// and space, arrows and editing keys never reach the composer). The surface
// on top of the thread's group decides: its terminal tab, another document
// tab, or the composer. A terminal that held focus right before the row press
// (a dock terminal, whose group still shows the chat) wins over the composer.
// This module is the pure decision plus the press capture; `history.ts`
// performs the focus move and its guards.
import { lastFocusedTerminal, terminalHasFocus } from '../terminal/focus.ts'

export type RefocusSurface =
  | { kind: 'composer'; paneId: string }
  | { kind: 'terminal'; paneId: string; terminalId: string }
  | { kind: 'document'; paneId: string }

export interface RefocusInput {
  /** Leaves (split panes) showing the thread, in tree order. */
  leaves: readonly string[]
  focusedPaneId: string
  /** The chosen leaf's active tab, when it has a group. */
  activeTab: { kind: string; terminalId?: string } | null
  /** Terminal focused right before the row press, for this thread. */
  pressedTerminalId: string | null
}

/**
 * Where focus goes when the already-open thread is opened again. The focused
 * pane wins when it shows the thread; otherwise the first pane showing it
 * takes focus, so a split never duplicates the thread into the focused pane.
 * Null when no pane shows it (not already open).
 */
export function refocusTarget(input: RefocusInput): RefocusSurface | null {
  const paneId = input.leaves.includes(input.focusedPaneId) ? input.focusedPaneId : input.leaves[0]
  if (!paneId) return null
  if (input.pressedTerminalId) return { kind: 'terminal', paneId, terminalId: input.pressedTerminalId }
  if (input.activeTab?.kind === 'terminal' && input.activeTab.terminalId)
    return { kind: 'terminal', paneId, terminalId: input.activeTab.terminalId }
  if (input.activeTab && input.activeTab.kind !== 'chat') return { kind: 'document', paneId }
  return { kind: 'composer', paneId }
}

// The press that precedes a row click: by click time the terminal has
// blurred, so whether it held focus is captured on mouse-down. A press is
// consumed by the open it leads to and expires, so a drag (whose click is
// suppressed) never arms a later keyboard open.
const PRESS_MS = 2000
let press: { threadId: string; terminalId: string | null; ordinary: boolean; at: number } | null = null

/** A thread row was pressed: remember a terminal of this thread holding focus. */
export function noteThreadRowPress(threadId: string, ordinary = true) {
  const terminal = terminalHasFocus() ? lastFocusedTerminal() : null
  press = { threadId, terminalId: terminal?.threadId === threadId ? terminal.id : null, ordinary, at: Date.now() }
}

/** The terminal captured for this thread's press, consuming the press. */
export function takeThreadRowPress(threadId: string): { terminalId: string | null; ordinary: boolean } | null {
  const taken = press
  press = null
  if (!taken || taken.threadId !== threadId || Date.now() - taken.at > PRESS_MS) return null
  return { terminalId: taken.terminalId, ordinary: taken.ordinary }
}
