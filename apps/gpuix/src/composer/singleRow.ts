// Single-row started-chat composer (#292, first slice): while the draft fits
// on one visual line, the footer row (model, permission, interaction and
// stash controls) stands down and the editor card is the whole composer.
// The editor itself never remounts, so caret, selection, attachments and
// IME composition survive the footer coming and going. The editor width is
// the same in both states, so a wrapped draft cannot oscillate: growing
// past one line shows the footer, shortening back to one line hides it.
//
// This module is the pure half: when the footer may stand down.
// `Composer.tsx` measures the editor's visual lines and builds the snapshot.

/** A snapshot of everything that keeps the footer row on screen. */
export interface SingleRowState {
  /** A started chat (a thread composer), not a new-chat draft. */
  started: boolean
  /** The new-chat launch morph is holding the draft in place. */
  launch: boolean
  /** A Pal chat box, which already has no footer. */
  chatOnly: boolean
  /** The legacy composer shape, chosen in Settings, keeps its footer. */
  legacy: boolean
  /** Visual lines in the editor, measured from its laid-out height. */
  lines: number
  /** The draft holds a newline, even before the height measurement lands. */
  hasNewline: boolean
  /** Attachments are in the tray above the editor. */
  attachments: boolean
  /** Quote chips sit above the editor. */
  quotes: boolean
  /** A paste notice is waiting on a choice. */
  notices: boolean
  /** Feedback or an error line is showing under the editor. */
  message: boolean
  /** A queued follow-up is being edited in place. */
  editingQueued: boolean
  /** The stashed-prompts list is open above the composer. */
  stashOpen: boolean
  /** A caught secret is waiting above the composer. */
  secretCaught: boolean
  /**
   * A mode the person should keep seeing: an elevated permission mode
   * (auto or full access) or a non-default interaction mode (plan, debug).
   */
  elevatedMode: boolean
  /** Something outside the composer asked for the footer (model picker). */
  footerPinned: boolean
}

export function composerSingleRow(state: SingleRowState): boolean {
  return state.started
    && !state.launch
    && !state.chatOnly
    && !state.legacy
    && state.lines <= 1
    && !state.hasNewline
    && !state.attachments
    && !state.quotes
    && !state.notices
    && !state.message
    && !state.editingQueued
    && !state.stashOpen
    && !state.secretCaught
    && !state.elevatedMode
    && !state.footerPinned
}
