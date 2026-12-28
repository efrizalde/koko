// Space 1 to Space 9 pick spaces 1-8 and the last one (the browser-tab
// convention), rebindable in Settings, Keyboard (#35). They ship on
// ctrl+1 to ctrl+9 on macOS and alt+1 to alt+9 elsewhere, where
// Ctrl+1-9 pick tabs. Only with two or more spaces. A focused terminal
// keeps a shipped chord for its shell (ctrl+digits are control bytes for
// its PTY); a recorded chord is the explicit override that reaches the
// app. macOS's optional Mission Control shortcuts ("Switch to Desktop
// N") take ctrl+digits before the app.
import type { EventPayload } from '@gpuix/react'
import { chordMatches, commandChord, customChordClaim, isCustomized } from '../nav/keybindings.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { editableHasFocus } from '../platform/editableFocus.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { activateSpace } from './current.ts'
import { getSpaces } from './store.ts'

/** Which space a number picks: 1-8 by position, 9 the last. Flip `LAST_ON_NINE` to make 9 an ordinary ninth space. */
const LAST_ON_NINE = true

export function spaceForDigit(digit: number, count: number): number | null {
  if (digit < 1 || digit > 9) return null
  const index = LAST_ON_NINE && digit === 9 ? count - 1 : digit - 1
  return index < count ? index : null
}

export function spaceKey(event: EventPayload): boolean {
  if (event.isHeld) return false
  const { supported, spaces } = getSpaces()
  if (supported !== true || spaces.length < 2) return false
  for (let n = 1; n <= 9; n++) {
    const id = `space-${n}`
    const chord = commandChord(id)
    if (!chord || !chordMatches(chord, event)) continue
    // A bare hand-edited chord does not steal typing, a shipped default
    // yields to an explicit binding on the same chord, and a focused
    // terminal keeps the shipped chord for its shell.
    if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
    if (!isCustomized(id) && customChordClaim(event, [id])) return false
    if (terminalHasFocus() && !isCustomized(id)) return false
    const index = spaceForDigit(n, spaces.length)
    if (index === null) return false
    activateSpace(spaces[index]!.id, 'keyboard')
    return true
  }
  return false
}

/** Register the shortcuts. Called once by the app shell. */
export const startSpaceKeys = () => addWindowKeyHandler(spaceKey)
