// The show-window shortcut (#741): one system-wide chord that raises the
// main window from any app. It is the `show-window` bindable command
// (`nav/keybindings.ts`, unassigned by default) plus its own on/off switch,
// registered with the operating system so it fires while another app has
// focus. The floating mini window from the same issue is not part of this.
//
// Registration is per platform, through the same FFI route the rest of the
// shell uses (`bun:ffi`, see `shell/window.ts`):
// - Windows: `RegisterHotKey` on this thread, `WM_HOTKEY` read with a
//   short `PeekMessageW` poll. A chord another app owns fails to register.
// - macOS: Carbon `RegisterEventHotKey`, which needs no accessibility
//   permission. A chord another app owns fails to register.
// - Linux: an X11 key grab on the root window, read with an `XPending`
//   poll. Wayland has no global keys for apps, so there the control says
//   so instead of accepting a binding that will never fire.
//
// A failed rebind keeps the previously active binding registered and
// reports why, so the person is never left with no working shortcut and no
// explanation. Clearing the binding or turning the switch off unregisters
// at once. While Settings records any shortcut the registration is paused,
// so the chord being recorded cannot fire it.
import { dlopen, FFIType, JSCallback, ptr, read, type Pointer } from 'bun:ffi'
import { useSyncExternalStore } from 'react'
import { commandChord, formatChord, type Chord } from '../nav/keybindings.ts'
import { load, save } from './persist.ts'

export const SHOW_WINDOW_COMMAND = 'show-window'
const ENABLED_KEY = 'koko.showWindowShortcut.enabled'

export interface ShortcutSupport {
  supported: boolean
  /** Why not, in plain words for the Settings row, when unsupported. */
  reason?: string
}

/** Whether this session can register a system-wide chord at all. */
export function shortcutSupport(
  platform: NodeJS.Platform = process.platform,
  env: Record<string, string | undefined> = process.env,
): ShortcutSupport {
  if (platform === 'darwin' || platform === 'win32') return { supported: true }
  if (platform === 'linux' || platform === 'freebsd') {
    if (env.XDG_SESSION_TYPE === 'wayland' || (env.WAYLAND_DISPLAY && !env.DISPLAY)) {
      return { supported: false, reason: 'Wayland does not let apps take a system-wide shortcut, so this cannot be set here.' }
    }
    if (!env.DISPLAY) return { supported: false, reason: 'No X11 display is available, so a system-wide shortcut cannot be set here.' }
    return { supported: true }
  }
  return { supported: false, reason: 'A system-wide shortcut is not available on this platform.' }
}

// ---- chord to platform key ----

/** A chord in one platform's terms: its modifier mask and its key code. */
export interface PlatformChord { modifiers: number; key: number }

const range = (from: string, to: string, base: number): Record<string, number> =>
  Object.fromEntries(Array.from({ length: to.charCodeAt(0) - from.charCodeAt(0) + 1 }, (_, i) => [String.fromCharCode(from.charCodeAt(0) + i), base + i]))
const functionKeys = (base: number, codes?: number[]): Record<string, number> =>
  Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`f${i + 1}`, codes ? codes[i]! : base + i]))

/** Windows virtual-key codes. */
const WIN_KEYS: Record<string, number> = {
  ...range('a', 'z', 0x41), ...range('0', '9', 0x30), ...functionKeys(0x70),
  enter: 0x0d, escape: 0x1b, tab: 0x09, space: 0x20, ' ': 0x20, backspace: 0x08, delete: 0x2e,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  ',': 0xbc, '.': 0xbe, '/': 0xbf, ';': 0xba, "'": 0xde, '[': 0xdb, ']': 0xdd, '\\': 0xdc, '-': 0xbd, '=': 0xbb, '`': 0xc0,
}

/** macOS ANSI virtual key codes (Carbon `Events.h` kVK_ANSI_* and friends). */
const MAC_KEYS: Record<string, number> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15,
  y: 16, t: 17, '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '=': 24, '9': 25, '7': 26,
  '-': 27, '8': 28, '0': 29, ']': 30, o: 31, u: 32, '[': 33, i: 34, p: 35, enter: 36, l: 37, j: 38,
  "'": 39, k: 40, ';': 41, '\\': 42, ',': 43, '/': 44, n: 45, m: 46, '.': 47, tab: 48, space: 49,
  ' ': 49, '`': 50, backspace: 51, escape: 53,
  ...functionKeys(0, [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90, -1, -1, -1, -1]),
  home: 115, pageup: 116, delete: 117, end: 119, pagedown: 121, left: 123, right: 124, down: 125, up: 126,
}

/** X11 keysyms. */
const X_KEYS: Record<string, number> = {
  ...range('a', 'z', 0x61), ...range('0', '9', 0x30), ...functionKeys(0xffbe),
  enter: 0xff0d, escape: 0xff1b, tab: 0xff09, space: 0x20, ' ': 0x20, backspace: 0xff08, delete: 0xffff,
  left: 0xff51, up: 0xff52, right: 0xff53, down: 0xff54, home: 0xff50, end: 0xff57, pageup: 0xff55, pagedown: 0xff56,
  ',': 0x2c, '.': 0x2e, '/': 0x2f, ';': 0x3b, "'": 0x27, '[': 0x5b, ']': 0x5d, '\\': 0x5c, '-': 0x2d, '=': 0x3d, '`': 0x60,
}

/**
 * The chord as this platform registers it, or null when the key has no
 * platform code (a layout key the recorder captured but no table names).
 * `mod` is Command on macOS and Control elsewhere, as in every shortcut.
 */
export function platformChord(platform: NodeJS.Platform, chord: Chord): PlatformChord | null {
  const table = platform === 'darwin' ? MAC_KEYS : platform === 'win32' ? WIN_KEYS : X_KEYS
  const key = table[chord.key]
  if (key === undefined || key < 0) return null
  // Modifier masks: Carbon cmdKey/shiftKey/optionKey/controlKey on macOS,
  // MOD_ALT/MOD_CONTROL/MOD_SHIFT on Windows, Shift/Control/Mod1 on X11.
  const modifiers = platform === 'darwin'
    ? (chord.mod ? 0x0100 : 0) | (chord.shift ? 0x0200 : 0) | (chord.alt ? 0x0800 : 0) | (chord.ctrl ? 0x1000 : 0)
    : platform === 'win32'
      ? (chord.alt ? 0x0001 : 0) | (chord.mod || chord.ctrl ? 0x0002 : 0) | (chord.shift ? 0x0004 : 0) | 0x4000 // MOD_NOREPEAT
      : (chord.shift ? 1 : 0) | (chord.mod || chord.ctrl ? 4 : 0) | (chord.alt ? 8 : 0)
  return { modifiers, key }
}

// ---- platform registration ----

type Registration = { ok: true; dispose: () => void } | { ok: false; error: string }
type Register = (spec: PlatformChord, onPress: () => void) => Registration

const taken = 'Another app already uses that shortcut, so it was not changed.'

let winId = 0x4b4f
const registerWindows: Register = (spec, onPress) => {
  const { symbols } = dlopen('user32.dll', {
    RegisterHotKey: { args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
    UnregisterHotKey: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    PeekMessageW: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u32], returns: FFIType.i32 },
  })
  const id = ++winId
  if (!symbols.RegisterHotKey(null, id, spec.modifiers, spec.key)) return { ok: false, error: taken }
  const message = new Uint8Array(64)
  // WM_HOTKEY is posted to this thread's queue; a short poll reads it
  // without a message loop of our own. wParam carries the hotkey id.
  const timer = setInterval(() => {
    while (symbols.PeekMessageW(ptr(message), null, 0x0312, 0x0312, 1)) {
      if (Number(new BigUint64Array(message.buffer, 8, 1)[0]) === id) onPress()
    }
  }, 50)
  return { ok: true, dispose: () => { clearInterval(timer); symbols.UnregisterHotKey(null, id) } }
}

let macHandler: JSCallback | undefined
let macPress: (() => void) | null = null
const registerMac: Register = (spec, onPress) => {
  const { symbols } = dlopen('/System/Library/Frameworks/Carbon.framework/Carbon', {
    GetApplicationEventTarget: { args: [], returns: FFIType.ptr },
    InstallEventHandler: { args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    RegisterEventHotKey: { args: [FFIType.u32, FFIType.u32, FFIType.u64, FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
    UnregisterEventHotKey: { args: [FFIType.ptr], returns: FFIType.i32 },
  })
  const target = symbols.GetApplicationEventTarget() as Pointer
  if (!macHandler) {
    macHandler = new JSCallback(() => { macPress?.(); return 0 }, { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 })
    // One EventTypeSpec: kEventClassKeyboard ('keyb'), kEventHotKeyPressed.
    const spec = new Uint32Array([0x6b657962, 5])
    const status = symbols.InstallEventHandler(target, macHandler.ptr, 1, ptr(spec), null, null)
    if (status !== 0) return { ok: false, error: 'macOS refused the shortcut handler, so it was not changed.' }
  }
  const out = new BigUint64Array(1)
  // EventHotKeyID by value: signature 'KOKO' in the high word, id 1 low.
  const status = symbols.RegisterEventHotKey(spec.key, spec.modifiers, (0x4b4f4b4fn << 32n) | 1n, target, 0, ptr(out))
  if (status !== 0) return { ok: false, error: taken }
  const ref = Number(out[0]) as unknown as Pointer
  macPress = onPress
  return { ok: true, dispose: () => { if (macPress === onPress) macPress = null; symbols.UnregisterEventHotKey(ref) } }
}

let xError: JSCallback | undefined
let xErrorCode = 0
const registerX11: Register = (spec, onPress) => {
  const { symbols } = dlopen('libX11.so.6', {
    XOpenDisplay: { args: [FFIType.ptr], returns: FFIType.ptr },
    XCloseDisplay: { args: [FFIType.ptr], returns: FFIType.i32 },
    XDefaultRootWindow: { args: [FFIType.ptr], returns: FFIType.u64 },
    XKeysymToKeycode: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.u8 },
    XGrabKey: { args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.u64, FFIType.i32, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    XUngrabKey: { args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.u64], returns: FFIType.i32 },
    XPending: { args: [FFIType.ptr], returns: FFIType.i32 },
    XNextEvent: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    XSync: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    XSetErrorHandler: { args: [FFIType.ptr], returns: FFIType.ptr },
  })
  const display = symbols.XOpenDisplay(null) as Pointer | null
  if (!display) return { ok: false, error: 'No X11 display is available, so the shortcut was not changed.' }
  const fail = (error: string): Registration => { symbols.XCloseDisplay(display); return { ok: false, error } }
  const keycode = symbols.XKeysymToKeycode(display, BigInt(spec.key))
  if (!keycode) return fail('That key cannot be taken system-wide here, so the shortcut was not changed.')
  // A grab another client owns reports BadAccess through the error handler,
  // not the return value. Install ours for the grab, then sync to hear it.
  xError ??= new JSCallback((_display: Pointer, event: Pointer) => {
    // XErrorEvent.error_code: after type, display, resourceid and serial.
    xErrorCode = read.u8(event, 32) || 1
    return 0
  }, { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 })
  const root = symbols.XDefaultRootWindow(display)
  // Caps Lock (LockMask) and Num Lock (Mod2Mask) must not change the chord.
  const variants = [0, 2, 16, 18].map((lock) => spec.modifiers | lock)
  xErrorCode = 0
  const previous = symbols.XSetErrorHandler(xError.ptr)
  for (const modifiers of variants) symbols.XGrabKey(display, keycode, modifiers, root, 0, 1, 1)
  symbols.XSync(display, 0)
  symbols.XSetErrorHandler(previous)
  if (xErrorCode !== 0) {
    for (const modifiers of variants) symbols.XUngrabKey(display, keycode, modifiers, root)
    return fail(taken)
  }
  const event = new Uint8Array(192)
  const timer = setInterval(() => {
    while (symbols.XPending(display) > 0) {
      symbols.XNextEvent(display, ptr(event))
      const view = new DataView(event.buffer)
      // XKeyEvent: type 2 (KeyPress), state at 80, keycode at 84.
      if (view.getInt32(0, true) === 2 && view.getUint32(84, true) === keycode
        && (view.getUint32(80, true) & ~18) === spec.modifiers) onPress()
    }
  }, 50)
  return {
    ok: true,
    dispose: () => {
      clearInterval(timer)
      for (const modifiers of variants) symbols.XUngrabKey(display, keycode, modifiers, root)
      symbols.XCloseDisplay(display)
    },
  }
}

const platformRegister = (platform: NodeJS.Platform): Register =>
  platform === 'darwin' ? registerMac : platform === 'win32' ? registerWindows : registerX11

// ---- the binding in force ----

export interface ShowWindowState {
  enabled: boolean
  support: ShortcutSupport
  /** The chord registered with the system right now, if any. */
  active: string | null
  /** Why the last change was refused, shown next to the control. */
  error: string | null
}

let state: ShowWindowState = {
  enabled: load<boolean>(ENABLED_KEY, true) !== false,
  support: shortcutSupport(),
  active: null,
  error: null,
}
let activeDispose: (() => void) | null = null
let pressHandler: () => void = () => {}
let paused = false
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }
const setState = (patch: Partial<ShowWindowState>) => { state = { ...state, ...patch }; emit() }

export const showWindowState = (): ShowWindowState => state
export function useShowWindowState(): ShowWindowState {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => state,
  )
}

/** A register function tests can stand in for; the platform one by default. */
export type RegisterFn = Register
let registerFn: Register | null = null
export function setRegisterFnForTest(fn: Register | null) { registerFn = fn }
export function setShortcutSupportForTest(support: ShortcutSupport | null) {
  setState({ support: support ?? shortcutSupport() })
}

/**
 * Make `chord` the system-wide binding (null clears it). The new chord
 * registers first; only then does the old one go, so a refusal keeps the
 * old binding working and says why. While the switch is off or recording
 * pauses registration, nothing registers and the chord is remembered by
 * the caller (the saved binding), ready for switch-on or resume.
 */
export function applyShowWindowChord(chord: Chord | null): { ok: boolean; error?: string } {
  const wanted = chord && state.enabled && !paused ? formatChord(chord) : null
  if (wanted === state.active) { if (state.error) setState({ error: null }); return { ok: true } }
  if (!wanted) {
    activeDispose?.()
    activeDispose = null
    setState({ active: null, error: null })
    return { ok: true }
  }
  if (!state.support.supported) {
    setState({ error: state.support.reason ?? null })
    return { ok: false, error: state.support.reason }
  }
  const spec = platformChord(process.platform, chord!)
  if (!spec) {
    const error = 'That key cannot be taken system-wide here, so the shortcut was not changed.'
    setState({ error })
    return { ok: false, error }
  }
  let result: Registration
  try {
    result = (registerFn ?? platformRegister(process.platform))(spec, () => pressHandler())
  } catch {
    result = { ok: false, error: 'The system refused that shortcut, so it was not changed.' }
  }
  if (!result.ok) {
    setState({ error: result.error })
    return { ok: false, error: result.error }
  }
  activeDispose?.()
  activeDispose = result.dispose
  setState({ active: wanted, error: null })
  return { ok: true }
}

/**
 * The on/off switch, separate from the binding: off unregisters at once
 * and keeps the chord; on registers the saved chord again, and a refusal
 * leaves the switch off with the reason beside it.
 */
export function setShowWindowEnabled(enabled: boolean): { ok: boolean; error?: string } {
  if (!enabled) {
    save(ENABLED_KEY, false)
    setState({ enabled: false })
    return applyShowWindowChord(commandChord(SHOW_WINDOW_COMMAND))
  }
  setState({ enabled: true })
  const result = applyShowWindowChord(commandChord(SHOW_WINDOW_COMMAND))
  if (!result.ok) {
    setState({ enabled: false })
    return result
  }
  save(ENABLED_KEY, true)
  return result
}

/** Pause while Settings records a shortcut, so the chord cannot fire. */
export function pauseShowWindowShortcut() {
  if (paused) return
  paused = true
  activeDispose?.()
  activeDispose = null
  if (state.active) setState({ active: null })
}

/** Resume after recording; a chord taken meanwhile reports its refusal. */
export function resumeShowWindowShortcut() {
  if (!paused) return
  paused = false
  applyShowWindowChord(commandChord(SHOW_WINDOW_COMMAND))
}

/**
 * Start the shortcut at launch: `onPress` raises the window. A saved chord
 * another app now owns reports in Settings and stays saved, so freeing the
 * chord and toggling the switch recovers it without re-recording.
 */
export function installShowWindowShortcut(onPress: () => void) {
  pressHandler = onPress
  applyShowWindowChord(commandChord(SHOW_WINDOW_COMMAND))
}
