// Stray typing and paste (#255): with focus on a non-editable surface (the
// transcript, the sidebar), printable typing and paste land in the composer
// instead of going nowhere. The guard list is the feature: any surface that
// owns the keyboard (an editable field, a dialog, a menu, a card, a
// terminal, a fullscreen layer, an active text selection) keeps its input.
//
// This module is the pure half: which keys count as stray text or paste, and
// whether the guard snapshot allows the redirect. `Composer.tsx` builds the
// snapshot from the live focus trackers and performs the insert.
import { isAltGrText, isMacKeys, isPrimaryChord, type KeyMods } from '../platform/keys.ts'

export interface StrayKeyEvent {
  key?: string | null
  keyChar?: string | null
  modifiers?: KeyMods
}

/**
 * The character a key press would type, when it is stray text for the
 * composer; null for everything else. Space is never stray text: on the
 * transcript it scrolls, and on a focused control it activates. Shortcut
 * chords (⌘/Ctrl) are never text, except AltGr compositions off macOS
 * (Ctrl+Alt reports the composed character in `keyChar`); ⌥-compositions on
 * macOS carry their character in `keyChar` too. A bare Alt+letter whose
 * character is the letter itself is a modifier chord, not text.
 */
export function strayChar(event: StrayKeyEvent): string | null {
  const m = event.modifiers
  if (m?.cmd) return null
  const altGr = !isMacKeys() && isAltGrText(event)
  if (m?.ctrl && !altGr) return null
  const char = event.keyChar ?? (event.key && [...event.key].length === 1 ? (m?.shift ? event.key.toUpperCase() : event.key) : null)
  if (!char || [...char].length !== 1) return null
  const code = char.codePointAt(0)!
  if (code <= 0x20 || code === 0x7f || (code >= 0x80 && code < 0xa0)) return null
  if (m?.alt && !altGr && char === event.key) return null
  return char
}

/** The paste chord, exactly as the composer's own paste branch reads it (Shift included, AltGr text excluded). */
export function isStrayPaste(event: StrayKeyEvent): boolean {
  return event.key === 'v' && isPrimaryChord(event.modifiers, { shift: 'any' })
}

/** A snapshot of every surface that could own the keyboard when a stray key lands. */
export interface StrayEnv {
  /** The composer cannot take text (a read-only conversation). */
  readOnly: boolean
  /** This composer is in the focused pane. */
  paneFocused: boolean
  /** The pane is a frozen outgoing page. */
  paneFrozen: boolean
  /** The focused group's chat tab is on top (no document, terminal or preview tab over it). */
  chatTabActive: boolean
  pageHome: boolean
  settingsOpen: boolean
  paletteOpen: boolean
  /** A nav overlay (sessions, archived, handoff) is open. */
  navOverlayOpen: boolean
  /** A kit overlay (dialog, sheet, select, combobox popup) is open. */
  kitOverlayOpen: boolean
  /** A nav dialog is open. */
  dialogOpen: boolean
  /** A nav menu or context menu is open. */
  menuOpen: boolean
  /** A composer picker menu is open. */
  pickerOpen: boolean
  terminalFocused: boolean
  /** A file editor holds focus. */
  fileEditorFocused: boolean
  /** Any editable field holds focus (`platform/editableFocus.ts`). */
  editableFocused: boolean
  /** A request card's root holds focus. */
  cardFocused: boolean
  /** A fullscreen layer (image preview, visual viewer, app view) is open. */
  fullscreenOpen: boolean
  /** The pasted-secret catcher is holding a key in this composer. */
  secretCatch: boolean
  /** This composer's completion menu is open. */
  completionOpen: boolean
  /** Text is selected in the transcript (the Quote toolbar's moment). */
  selectionActive: boolean
}

/**
 * Whether a stray key may move to the composer. Every guard stands the
 * redirect down; an active selection blocks typing (the selection is a
 * deliberate act the reader may still quote or copy) but not paste, which
 * has no other target than the composer.
 */
export function strayAllowed(env: StrayEnv, kind: 'type' | 'paste'): boolean {
  if (env.readOnly || !env.paneFocused || env.paneFrozen || !env.chatTabActive || !env.pageHome) return false
  if (env.settingsOpen || env.paletteOpen || env.navOverlayOpen) return false
  if (env.kitOverlayOpen || env.dialogOpen || env.menuOpen || env.pickerOpen) return false
  if (env.terminalFocused || env.fileEditorFocused || env.editableFocused || env.cardFocused) return false
  if (env.fullscreenOpen || env.secretCatch || env.completionOpen) return false
  if (kind === 'type' && env.selectionActive) return false
  return true
}
