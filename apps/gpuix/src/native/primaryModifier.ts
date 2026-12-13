// GPUI sends bare modifier transitions as ModifiersChangedEvent. GPUIX only forwards
// keystrokes, so the composer can't use keyDown/keyUp to preview Ctrl/⌘ by itself.
import { dlopen, FFIType } from 'bun:ffi'
import { onFrame } from './frame.ts'
import { cls, getObjc, sel } from './objc.ts'
import { onWindowStateChange, windowStateReport } from './windowState.ts'
import { isWindowFocused } from '../shell/window.ts'

function primaryReader() {
  if (process.platform === 'win32') {
    const { symbols } = dlopen('user32.dll', {
      GetAsyncKeyState: { args: [FFIType.i32], returns: FFIType.i16 },
    })
    // The GPUI message queue lives on a different thread. Read the down bit, not the pressed-since-last-call bit.
    return () => symbols.GetAsyncKeyState(0x11 /* VK_CONTROL */) < 0 && symbols.GetAsyncKeyState(0x12 /* VK_MENU, including AltGr */) >= 0
  }
  if (process.platform === 'darwin') {
    const o = getObjc(), event = cls(o, 'NSEvent'), flags = sel(o, 'modifierFlags')
    return () => (Number(o.msgU64(event, flags)) & (1 << 20)) !== 0
  }
  return null
}

let reader: (() => boolean) | null | undefined

/** Only sample while the window is active. Delivery itself always uses the input event, not the preview. */
export function observePrimaryModifier(change: (held: boolean) => void) {
  if (reader === undefined) reader = primaryReader()
  const read = reader
  if (!read) return null
  let stop: (() => void) | undefined
  let held = false
  const publish = (next: boolean) => {
    if (next === held) return
    held = next
    change(next)
  }
  const sample = () => publish(read())
  const sync = () => {
    if (windowStateReport()?.focused ?? isWindowFocused()) {
      sample()
      stop ??= onFrame(sample)
    } else {
      stop?.()
      stop = undefined
      publish(false)
    }
  }
  sync()
  const unsubscribe = onWindowStateChange(sync)
  return () => { unsubscribe(); stop?.() }
}
