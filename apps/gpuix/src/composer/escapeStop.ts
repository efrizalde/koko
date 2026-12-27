// Escape in the composer (#735): one press does one thing. The composer's own
// claims go first (a caught secret kept as text from detection, its name form
// cancelled back to detection, or a pending store left alone, a queued edit cancelled, the
// completion menu dismissed, the stash list closed), then the thread's (a text
// selection cleared, the find bar and its highlight closed). Only an Escape
// nothing else claimed stops the running turn, exactly like the stop control.
// With no turn running it keeps its current behavior: nothing.
//
// This module is the pure half: the order of claims. `Composer.tsx` builds the
// snapshot from the live state, performs the action, and marks the press
// consumed so no window handler takes the same one. A picker, menu, dialog or
// approval card that owns Escape is not an action here: its own handler takes
// the press (or, for a card, the window handler after this one), so `blocked`
// only stands the stop down and lets the press travel on.

/** A snapshot of everything that could claim an Escape in the composer. */
export interface ComposerEscapeState {
  /** Marked IME input is composing: Escape belongs to the composition. */
  composing: boolean
  /** A pasted secret is caught above the composer in its detection state: Escape keeps it as text. */
  secretCaught: boolean
  /** The caught secret's name form is open: Escape returns to detection, never keeps it as text. */
  secretNameOpen: boolean
  /** The name form is storing: Escape is consumed and the pending store is left alone. */
  secretStoring: boolean
  /** A queued follow-up is being edited: Escape cancels the edit. */
  editingQueued: boolean
  /** The `@ $ /` completion menu is open: Escape dismisses it. */
  completionOpen: boolean
  /** The stashed-prompts list is open above the composer. */
  stashOpen: boolean
  /** A thread text selection (and its toolbar) is active in this pane. */
  selectionActive: boolean
  /** The find bar is open in this pane, with its match highlight. */
  findOpen: boolean
  /**
   * Something outside the composer owns this Escape: a picker, menu, dialog,
   * palette or fullscreen layer, or an approval card the window handler will
   * route the press to. The stop stands down; the press is not consumed here.
   */
  blocked: boolean
  /** A turn is running (the stop control is showing, or about to). */
  running: boolean
  /** `running` only because a send is unanswered: there is no turn to stop yet. */
  starting: boolean
  /** The composer can stop its thread (a thread composer, not a new chat). */
  hasStop: boolean
  /** A read-only or frozen composer never stops a turn. */
  readOnly: boolean
  /** A stop is already pending: the press is consumed, no second interrupt. */
  stopping: boolean
}

export type ComposerEscapeAction =
  | 'keep-secret'
  | 'cancel-secret-name'
  | 'secret-storing'
  | 'cancel-queued-edit'
  | 'dismiss-completion'
  | 'close-stash'
  | 'clear-selection'
  | 'close-find'
  | 'stop'
  | 'stopping'
  | 'none'

/** What one plain Escape in the composer does, in claim order. */
export function composerEscapeAction(state: ComposerEscapeState): ComposerEscapeAction {
  if (state.composing) return 'none'
  if (state.secretStoring) return 'secret-storing'
  if (state.secretNameOpen) return 'cancel-secret-name'
  if (state.secretCaught) return 'keep-secret'
  if (state.editingQueued) return 'cancel-queued-edit'
  if (state.completionOpen) return 'dismiss-completion'
  if (state.stashOpen) return 'close-stash'
  if (state.selectionActive) return 'clear-selection'
  if (state.findOpen) return 'close-find'
  if (state.blocked || state.readOnly || state.starting || !state.running || !state.hasStop) return 'none'
  if (state.stopping) return 'stopping'
  return 'stop'
}
