// A key press on the page while the user has control, as the browser takes it.
import type { EventPayload } from '@gpuix/react'
import type { BrowserInput } from '../../../../packages/koko-client/src/types.ts'
import { isAltGrText, isMacKeys } from '../platform/keys.ts'

const NAMES: Record<string, string> = {
  enter: 'Enter', return: 'Enter', tab: 'Tab', escape: 'Escape', backspace: 'Backspace', delete: 'Delete', insert: 'Insert', space: 'Space',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown',
}
/** Editing chords the page gets. Every other one with the platform's main key stays Koko's own. */
const EDITING = new Set(['a', 'z', 'y', 'x', 'c', 'backspace', 'delete', 'left', 'right', 'up', 'down'])

/** `paste` asks for the clipboard's text; null leaves the key to Koko. */
export function browserKey(event: Pick<EventPayload, 'key' | 'keyChar' | 'modifiers'>): BrowserInput | 'paste' | null {
  const key = event.key ?? '', m = event.modifiers
  // F6 moves between Koko's areas: the way out of the page by keyboard.
  if (!key || key === 'f6') return null
  if (!isMacKeys() && isAltGrText(event)) return { type: 'text', text: event.keyChar! }
  const primary = isMacKeys() ? !!m?.cmd : !!m?.ctrl
  if (primary) {
    if (key === 'v') return 'paste'
    if (!EDITING.has(key)) return null
    return { type: 'key', key: ['primary', ...(m?.shift ? ['shift'] : []), ...(m?.alt ? ['alt'] : []), NAMES[key] ?? key].join('+') }
  }
  if (m?.cmd || m?.ctrl) return null
  const named = NAMES[key] ?? (/^f\d{1,2}$/.test(key) ? key.toUpperCase() : null)
  if (named && named !== 'Space') return { type: 'key', key: [...(m?.shift ? ['shift'] : []), ...(m?.alt ? ['alt'] : []), named].join('+') }
  const text = key === 'space' ? ' ' : event.keyChar ?? (key.length === 1 ? (m?.shift ? key.toUpperCase() : key) : '')
  return text ? { type: 'text', text } : null
}
