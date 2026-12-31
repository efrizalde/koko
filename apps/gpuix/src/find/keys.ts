// Find in thread (#297): ⌘F (Ctrl+F off macOS) opens the focused pane's find bar on its thread, or
// focuses the open one; ⌘G / ⇧⌘G step while it is open. The open chord is rebindable in
// Settings › Keyboard (#35): a focused terminal keeps the shipped chord for its own find, and an
// explicit binding is the override that reaches the app. A file editor, a document tab over the
// chat, and other pages (Notes, Pull requests) keep their own find either way.
import type { EventPayload } from '@gpuix/react'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { chordMatches, commandChord, isCustomized } from '../nav/keybindings.ts'
import { isOtherCommand, isPrimaryNotAltGr } from '../platform/keys.ts'
import { editableHasFocus } from '../platform/editableFocus.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { editorHasFocus } from '../dock/editorFocus.ts'
import { focusedGroup, tabsInView } from '../tabs/open.ts'
import { CHAT } from '../tabs/model.ts'
import { getFocusedPaneId, getPaneState } from '../state.ts'
import { getFind, openFind, stepFind } from './store.ts'

/** The pane whose chat would take the find chord now, with its thread, or null.
 *  `allowTerminal` is the explicit-binding override: the shipped chord stays
 *  the terminal's, a recorded one reaches the app. */
export function findPane(allowTerminal = false): { paneId: string; threadId: string } | null {
  if (!tabsInView() || (terminalHasFocus() && !allowTerminal) || editorHasFocus()) return null
  const paneId = getFocusedPaneId()
  const focused = focusedGroup()
  // A document tab (file, diff, terminal…) is on top of the chat: the key is the tab's.
  if (focused && focused.group.active !== CHAT) return null
  const threadId = getPaneState(paneId).selectedId
  return threadId ? { paneId, threadId } : null
}

// Output dialogs live above the thread and own its Find shortcut until closed.
let outputFind: (() => void) | null = null
export function registerOutputFind(open: () => void) {
  outputFind = open
  return () => { if (outputFind === open) outputFind = null }
}

export function onFindKey(event: EventPayload): boolean {
  const chord = commandChord('find-in-thread')
  if (chord && chordMatches(chord, event)) {
    // A bare hand-edited chord does not steal typing.
    if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
    if (outputFind) { outputFind(); return true }
    const pane = findPane(isCustomized('find-in-thread'))
    if (!pane) return false
    openFind(pane.paneId, pane.threadId)
    return true
  }
  const m = event.modifiers
  if (!isPrimaryNotAltGr(m) || isOtherCommand(m)) return false
  if (event.key === 'g') {
    const pane = findPane()
    if (!pane || !getFind(pane.paneId)) return false
    return stepFind(pane.paneId, !!m?.shift)
  }
  return false
}

let installed: (() => void) | null = null
/** Once per window (`App.tsx`). */
export function installFindKeys() {
  installed ??= addWindowKeyHandler(onFindKey)
}
