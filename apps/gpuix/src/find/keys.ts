// Find in thread (#297): ⌘F (Ctrl+F off macOS, `platform/keys.ts`) opens the focused pane's find bar on its thread, or
// focuses the open one; ⌘G / ⇧⌘G step while it is open. A focused terminal or file editor keeps these keys for its own find,
// a document tab over the chat keeps them for itself, and other pages (Notes, Pull requests) have their own ⌘F.
import type { EventPayload } from '@gpuix/react'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { isOtherCommand, isPrimaryNotAltGr } from '../platform/keys.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { editorHasFocus } from '../dock/editorFocus.ts'
import { focusedGroup, tabsInView } from '../tabs/open.ts'
import { CHAT } from '../tabs/model.ts'
import { getFocusedPaneId, getPaneState } from '../state.ts'
import { getFind, openFind, stepFind } from './store.ts'

/** The pane whose chat would take ⌘F now, with its thread, or null. */
export function findPane(): { paneId: string; threadId: string } | null {
  if (!tabsInView() || terminalHasFocus() || editorHasFocus()) return null
  const paneId = getFocusedPaneId()
  const focused = focusedGroup()
  // A document tab (file, diff, terminal…) is on top of the chat: the key is the tab's.
  if (focused && focused.group.active !== CHAT) return null
  const threadId = getPaneState(paneId).selectedId
  return threadId ? { paneId, threadId } : null
}

export function onFindKey(event: EventPayload): boolean {
  const m = event.modifiers
  if (!isPrimaryNotAltGr(m) || isOtherCommand(m)) return false
  if (event.key === 'f' && !m?.shift) {
    const pane = findPane()
    if (!pane) return false
    openFind(pane.paneId, pane.threadId)
    return true
  }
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
