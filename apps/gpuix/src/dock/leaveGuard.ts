// Leaving a file draft behind (#296): the decision every navigation away from an editor makes, plus the
// thread- and file-switch registries navigation consults (a leaf module, so navigation needs no import of the buffer store or the toast chain).
//
// A draft whose save already failed, or whose file changed on disk under it, blocks leaving: the reader first
// saves (or overwrites), reloads, or explicitly discards it. A dirty draft with autosave on is flushed first
// and blocks only if that flush fails. A dirty draft with autosave off is the manual-save contract: it stays
// in its tab with the unsaved dot, and closing the tab or window still asks. Nothing here writes or navigates;
// `autosave.ts` binds the decision to the buffers and the dialog.

/** The slice of a buffer the leave decision reads. */
export interface LeaveBufferState { dirty: boolean; saving: boolean; conflict: unknown; gone?: boolean; error: Error | null }

export type LeaveDecision =
  /** Nothing to lose: navigate now. */
  | 'allow'
  /** Autosave is on and edits are pending: attempt the save first, navigate only if it lands. */
  | 'flush'
  /** A save already failed: stay until the reader retries it or discards the draft. */
  | 'block-failed'
  /** The file changed on disk under the draft: stay until Overwrite or Reload. Never auto-overwrite. */
  | 'block-conflict'

export function leaveDecision(buffer: LeaveBufferState | undefined, autosaveOn: boolean): LeaveDecision {
  if (!buffer?.dirty) return 'allow'
  if (buffer.conflict || buffer.gone) return 'block-conflict'
  if (buffer.error) return 'block-failed'
  return autosaveOn ? 'flush' : 'allow'
}

/** The one notice for a buffer that cannot be left: a refused save and an external change never stack. */
export function leaveNotice(buffer: LeaveBufferState, name: string): { title: string; detail: string; primary: 'Save' | 'Overwrite'; discard: "Don't save" | 'Reload' } {
  if (buffer.gone && !buffer.conflict) {
    return {
      title: `${name} was deleted on disk`,
      detail: 'Your edits are kept here and are not saved over the checkout. Reload to discard them, or cancel and keep editing.',
      primary: 'Save',
      discard: 'Reload',
    }
  }
  if (buffer.conflict) {
    return {
      title: buffer.error ? `Failed to save ${name}` : `${name} changed on disk`,
      detail: buffer.error
        ? 'The file also changed on disk. Overwrite it with your edits, or reload it and discard them.'
        : 'Overwrite it with your edits, or reload it and discard them.',
      primary: 'Overwrite',
      discard: 'Reload',
    }
  }
  if (buffer.error) {
    return {
      title: `Failed to save ${name}`,
      detail: 'Your edits are kept here. Save again, or discard them to leave.',
      primary: 'Save',
      discard: "Don't save",
    }
  }
  return {
    title: `Save changes to ${name}?`,
    detail: 'Your edits are lost if you leave without saving.',
    primary: 'Save',
    discard: "Don't save",
  }
}

/**
 * The one primary action of a bulk close (the window-close dialog over several unsaved files):
 * plain saves stay "Save", a file that changed on disk is only ever written by the distinct
 * explicit "Overwrite" the dialog names, and a deleted file cannot be saved at all, so a bulk
 * close holding only deleted files has no primary — Don't save / Cancel decide. One button,
 * relabelled by what it will actually do, never a second notice stacked beside it.
 */
export function bulkSavePrimary(buffers: { conflict: unknown; gone?: boolean }[]): 'Save' | 'Overwrite' | 'Save and overwrite' | null {
  const saveable = buffers.filter((buffer) => !buffer.gone)
  if (!saveable.length) return null
  const overwrites = saveable.filter((buffer) => buffer.conflict).length
  if (!overwrites) return 'Save'
  return overwrites === saveable.length ? 'Overwrite' : 'Save and overwrite'
}

/**
 * The thread-switch guard: called with the thread being left and a `proceed` that re-runs the switch.
 * Returning true means the switch is blocked or deferred (a dialog or a flush owns `proceed` now).
 */
export type ThreadLeaveGuard = (fromThreadId: string, proceed: () => void) => boolean
let threadGuard: ThreadLeaveGuard | null = null
export function registerThreadLeaveGuard(guard: ThreadLeaveGuard) { threadGuard = guard }
export function threadLeaveBlocked(fromThreadId: string | null, proceed: () => void): boolean {
  return !!fromThreadId && !!threadGuard && threadGuard(fromThreadId, proceed)
}

/**
 * The file-switch guard, registered by `autosave.ts` (which owns the buffers, the flush, and the dialog).
 * Navigation modules consult this leaf registry instead of importing autosave, whose toast chain would
 * otherwise load into every isolated store import. The app always loads autosave (the window close guard
 * imports it) before any navigation can happen.
 */
export type FileLeaveGuard = (key: string, proceed: () => void) => boolean
let fileGuard: FileLeaveGuard | null = null
export function registerFileLeaveGuard(guard: FileLeaveGuard) { fileGuard = guard }
export function fileLeaveBlocked(key: string | null, proceed: () => void): boolean {
  return !!key && !!fileGuard && fileGuard(key, proceed)
}
