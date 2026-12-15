// GPUI sends bare modifier transitions as ModifiersChangedEvent. GPUIX only forwards
// keystrokes, so the composer can't use keyDown/keyUp to preview Ctrl/⌘ by itself, and
// the recent-thread switcher (#553) can't hear its hold modifier come up. Both poll
// the modifier instead, only while the window is active.
import { dlopen, FFIType } from 'bun:ffi'
import { onFrame } from './frame.ts'
import { cls, getObjc, sel } from './objc.ts'
import { onWindowStateChange, windowStateReport } from './windowState.ts'
import { isWindowFocused } from '../shell/window.ts'

/** The modifiers a hold can ride on: the primary shortcut key (⌘ / Ctrl), or Alt (⌥). */
export type HoldModifier = 'primary' | 'alt'

function modifierReader(kind: HoldModifier) {
  if (process.platform === 'win32') {
    const { symbols } = dlopen('user32.dll', {
      GetAsyncKeyState: { args: [FFIType.i32], returns: FFIType.i16 },
    })
    // The GPUI message queue lives on a different thread. Read the down bit, not the pressed-since-last-call bit.
    // AltGr reads as Ctrl+Alt, so each reader excludes the other half of it.
    return kind === 'primary'
      ? () => symbols.GetAsyncKeyState(0x11 /* VK_CONTROL */) < 0 && symbols.GetAsyncKeyState(0x12 /* VK_MENU, including AltGr */) >= 0
      : () => symbols.GetAsyncKeyState(0x12 /* VK_MENU */) < 0 && symbols.GetAsyncKeyState(0x11 /* VK_CONTROL, with Alt: AltGr */) >= 0
  }
  if (process.platform === 'darwin') {
    const o = getObjc(), event = cls(o, 'NSEvent'), flags = sel(o, 'modifierFlags')
    const bit = kind === 'primary' ? 1 << 20 /* NSEventModifierFlagCommand */ : 1 << 19 /* NSEventModifierFlagOption */
    return () => (Number(o.msgU64(event, flags)) & bit) !== 0
  }
  return null
}

const readers = new Map<HoldModifier, (() => boolean) | null>()

/**
 * Watch a hold modifier while the window is active; null where no reader
 * exists (Linux), where callers fall back to key-up events. The first sample
 * always reports, even when the modifier is already up, so a tap that ended
 * before the watch started still reads as a release. `blurred` marks the
 * report that comes from the window losing focus rather than the key coming
 * up, for callers that cancel instead of committing on focus loss.
 */
export function observeModifier(kind: HoldModifier, change: (held: boolean, blurred?: boolean) => void) {
  if (!readers.has(kind)) readers.set(kind, modifierReader(kind))
  const read = readers.get(kind)
  if (!read) return null
  let stop: (() => void) | undefined
  let held: boolean | null = null
  const publish = (next: boolean, blurred = false) => {
    if (next === held && !blurred) return
    held = next
    change(next, blurred)
  }
  const sample = () => publish(read())
  const sync = () => {
    if (windowStateReport()?.focused ?? isWindowFocused()) {
      sample()
      stop ??= onFrame(sample)
    } else {
      stop?.()
      stop = undefined
      publish(false, true)
    }
  }
  sync()
  const unsubscribe = onWindowStateChange(sync)
  return () => { unsubscribe(); stop?.() }
}

/** Only sample while the window is active. Delivery itself always uses the input event, not the preview. */
export function observePrimaryModifier(change: (held: boolean) => void) {
  return observeModifier('primary', change)
}
