// A key press while the other computer has the keyboard, as that computer takes it.
import type { EventPayload } from '@gpuix/react'
import type { ScreenInput, ScreenModifier } from '../../../../packages/koko-client/src/types.ts'
import { remoteModifiers } from '../../../../packages/koko-client/src/screenLive.ts'
import { isAltGrText, isMacKeys } from '../platform/keys.ts'

const NAMED = new Set(['enter', 'tab', 'escape', 'backspace', 'delete', 'insert', 'space', 'left', 'up', 'right', 'down', 'pageup', 'pagedown', 'end', 'home'])
const isFunctionKey = (key: string) => /^f([1-9]|1\d|2[0-4])$/.test(key)
const isPrintable = (text: string) => [...text].length === 1 && !/[\p{Cc}\p{Co}]/u.test(text)

type Modifiers = EventPayload['modifiers']
export function modifiersOf(m: Modifiers, there: string): ScreenModifier[] {
  const held: ScreenModifier[] = []
  if (m?.ctrl) held.push('ctrl')
  if (m?.alt) held.push('alt')
  if (m?.shift) held.push('shift')
  if (m?.cmd) held.push('meta')
  return remoteModifiers(held, isMacKeys() ? 'mac' : 'other', there)
}

/**
 * What to send for a key. `leave` gives the keyboard back to Koko: F6, which moves between Koko's areas everywhere else
 * too. Null is a key the other computer has no use for, such as a modifier alone.
 */
export function screenKey(event: Pick<EventPayload, 'key' | 'keyChar' | 'modifiers'>, there: string): ScreenInput | 'leave' | null {
  const key = event.key === 'return' ? 'enter' : event.key ?? '', m = event.modifiers
  if (!key) return null
  if (key === 'f6' && !m?.ctrl && !m?.alt && !m?.cmd) return 'leave'
  const char = event.keyChar && isPrintable(event.keyChar) ? event.keyChar : null
  if (!isMacKeys() && char && isAltGrText(event)) return { type: 'text', text: char }
  if (NAMED.has(key) || isFunctionKey(key)) {
    // A space on its own is text, so it stays in order with the letters around it.
    if (key === 'space' && !m?.ctrl && !m?.alt && !m?.cmd && !m?.shift) return { type: 'text', text: ' ' }
    return press(key, m, there)
  }
  // On a Mac, Option writes characters (Option S is ß), so the character is what was meant.
  const typed = !m?.ctrl && !m?.cmd && (!m?.alt || isMacKeys())
  if (typed) {
    const text = char ?? (isPrintable(key) ? (m?.shift ? key.toUpperCase() : key) : null)
    return text === null ? null : { type: 'text', text }
  }
  return isPrintable(key) ? press(key.toLowerCase(), m, there) : null
}

function press(key: string, m: Modifiers, there: string): ScreenInput {
  const modifiers = modifiersOf(m, there)
  return { type: 'key', key, ...(modifiers.length ? { modifiers } : {}) }
}
