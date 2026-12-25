// The toolbar, message menu and bound keys share the same selection actions.
//
// The window key handler is installed once from `main.tsx`. It consumes a
// key only while a selection toolbar is showing: a bound chord then shadows
// the built-in it collides with, a printable binding is never swallowed by
// type-to-focus (the stray-typing guard already stands down for a
// selection), Escape leaves, and copying collapses the bar so the next drag
// selects adjacent text instead of hitting it.
import { makeQuote } from '../composer/quotes.ts'
import { insertQuoteIntoComposer } from '../composer/store.ts'
import { focusThreadComposer } from '../composer/focus.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { chordMatches, commandChord } from '../nav/keybindings.ts'
import { openSaveToNote } from '../notes/store.ts'
import { clearNativeSelection, nativeSelectedText } from '../platform/os.ts'
import { editableHasFocus } from '../platform/editableFocus.ts'
import { editorHasFocus } from '../dock/editorFocus.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { cleanedBoundaryCopy } from './selectionCopy.ts'
import { armedPreviewCopy } from '../dock/previewCopy.ts'
import { copyText } from './store.ts'
import { isPrimaryChord } from '../platform/keys.ts'
import { focusPane, getPaneState } from '../state.ts'
import { hostLeaf } from '../tabs/open.ts'
import { clearQuoteSelection, closeMessageMenu, getMessageMenu, getQuoteSelection, menuSelection, type QuoteSelection } from './quoteSelection.ts'
import { beginSideSelection } from './sideChatSelection.ts'
import { openNewChatFromSelection } from './newChatFromSelection.tsx'

/** The selection as a citation chip in its own chat's composer; that composer takes the keyboard. */
export function quoteSelection(selection: QuoteSelection) {
  const quote = makeQuote(crypto.randomUUID(), selection.text, selection.threadId, selection.seq, selection.role)
  clearQuoteSelection()
  clearNativeSelection()
  if (!quote) return
  // Another pane's chat: quoting makes that pane the focused one, so typing
  // goes to the composer the chip landed in.
  focusPane(selection.paneId)
  insertQuoteIntoComposer(`thread:${selection.threadId}`, quote)
  focusThreadComposer(selection.paneId)
}

/** The selection into the shared Save to note picker, attributed to its thread. */
export function saveSelectionToNote(selection: QuoteSelection) {
  const pane = getPaneState(selection.paneId)
  const title = pane.open.thread?.id === selection.threadId
    ? pane.open.thread.title
    : pane.threads.find((thread) => thread.id === selection.threadId)?.title ?? ''
  clearQuoteSelection()
  clearNativeSelection()
  openSaveToNote({ text: selection.text, threadTitle: title, threadId: selection.threadId, seq: selection.seq, excerpt: { codeLanguage: selection.codeLanguage } })
}

/** The small new-chat composer with the selection attached as structured context. */
export function newChatFromSelection(selection: QuoteSelection) {
  clearQuoteSelection()
  clearNativeSelection()
  openNewChatFromSelection(selection)
}

export function sideChatFromSelection(selection: QuoteSelection, instant = false) {
  if (!beginSideSelection(selection, instant)) return false
  closeMessageMenu()
  clearQuoteSelection()
  clearNativeSelection()
  return true
}

let installed = false

/** Install the selection commands' window keys once. Returns the uninstaller. */
export function installSelectionKeys(): () => void {
  if (installed) return () => {}
  installed = true
  const off = addWindowKeyHandler((event) => {
    const menu = getMessageMenu()
    const selection = menu ? menuSelection(menu) : getQuoteSelection()
    if (!selection) {
      // A read-only prose selection outside the transcript (the Markdown preview) records no
      // quote selection, so its copy chord reaches the native copy with a following block's
      // marker still attached. Copy the cleaned text instead, only when cleaning changes it;
      // an editable, editor, or terminal selection is the user's own text and stays native.
      if (menu || event.key !== 'c' || !isPrimaryChord(event.modifiers)) return false
      if (editableHasFocus() || editorHasFocus() || terminalHasFocus()) return false
      // Select All in a long Markdown preview copies the whole file, not only
      // the sections that happen to be painted (#773).
      const whole = armedPreviewCopy(nativeSelectedText())
      if (whole) { copyText(whole); return true }
      const cleaned = cleanedBoundaryCopy(nativeSelectedText())
      if (!cleaned) return false
      copyText(cleaned)
      return true
    }
    const side = commandChord('start-side-chat-from-selection')
    if (side && chordMatches(side, event) && hostLeaf(selection.paneId) === selection.paneId) {
      return sideChatFromSelection(selection, true)
    }
    if (menu) return false
    const cite = commandChord('cite-selection')
    if (cite && chordMatches(cite, event)) {
      quoteSelection(selection)
      return true
    }
    const save = commandChord('save-selection-to-note')
    if (save && chordMatches(save, event)) {
      saveSelectionToNote(selection)
      return true
    }
    if (event.key === 'escape' && !event.modifiers?.cmd && !event.modifiers?.ctrl && !event.modifiers?.alt) {
      clearQuoteSelection()
      clearNativeSelection()
      return true
    }
    // Copying takes the cleaned selection text (a boundary selection carries no following
    // block marker), then collapses the bar so the next drag starts clean. A Select All
    // pressed in a Markdown preview after this selection was recorded copies the whole
    // file instead of the recorded text (#773).
    if (event.key === 'c' && isPrimaryChord(event.modifiers)) {
      copyText(armedPreviewCopy(nativeSelectedText()) ?? selection.copyText ?? selection.text)
      setTimeout(() => {
        if (getQuoteSelection() === selection) {
          clearQuoteSelection()
          clearNativeSelection()
        }
      }, 0)
      return true
    }
    return false
  })
  return () => {
    installed = false
    off()
  }
}
