// The show-window shortcut (#741): platform support and chord mapping,
// plus the registration rules with a stand-in registrar. A refused rebind
// keeps the old binding active, clearing or switching off unregisters,
// and recording pauses registration so the chord cannot fire.
import { afterEach, expect, test } from 'bun:test'
import { parseChord, resetCommandBinding, setCommandBinding } from '../nav/keybindings.ts'
import {
  applyShowWindowChord, pauseShowWindowShortcut, platformChord, resumeShowWindowShortcut,
  setRegisterFnForTest, setShortcutSupportForTest, setShowWindowEnabled, shortcutSupport,
  showWindowState, SHOW_WINDOW_COMMAND, type PlatformChord,
} from './globalShortcut.ts'

const chord = (text: string) => parseChord(text)!

afterEach(() => {
  applyShowWindowChord(null)
  resumeShowWindowShortcut()
  setRegisterFnForTest(null)
  setShortcutSupportForTest(null)
  resetCommandBinding(SHOW_WINDOW_COMMAND)
})

test('support: macOS and Windows yes, Wayland and display-less Linux no, with a reason', () => {
  expect(shortcutSupport('darwin', {}).supported).toBe(true)
  expect(shortcutSupport('win32', {}).supported).toBe(true)
  expect(shortcutSupport('linux', { DISPLAY: ':0' }).supported).toBe(true)
  const wayland = shortcutSupport('linux', { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-1', DISPLAY: ':0' })
  expect(wayland.supported).toBe(false)
  expect(wayland.reason).toContain('Wayland')
  expect(shortcutSupport('linux', {}).supported).toBe(false)
})

test('chords map to each platform key and modifier mask', () => {
  // macOS: Command is mod, Control stays literal, Carbon masks.
  expect(platformChord('darwin', chord('mod+shift+k'))).toEqual({ modifiers: 0x0100 | 0x0200, key: 40 })
  expect(platformChord('darwin', chord('ctrl+alt+f6'))).toEqual({ modifiers: 0x1000 | 0x0800, key: 97 })
  // Windows: mod is Control, with MOD_NOREPEAT so holding cannot repeat.
  expect(platformChord('win32', chord('mod+shift+k'))).toEqual({ modifiers: 0x0002 | 0x0004 | 0x4000, key: 0x4b })
  expect(platformChord('win32', chord('alt+enter'))).toEqual({ modifiers: 0x0001 | 0x4000, key: 0x0d })
  // X11: Control and Mod1 masks, keysyms.
  expect(platformChord('linux', chord('mod+alt+q'))).toEqual({ modifiers: 4 | 8, key: 0x71 })
  expect(platformChord('linux', chord('f6'))).toEqual({ modifiers: 0, key: 0xffc3 })
  // A key no table names cannot register anywhere.
  expect(platformChord('darwin', chord('mod+dead'))).toBeNull()
  expect(platformChord('win32', chord('mod+dead'))).toBeNull()
})

/** A registrar that refuses named keys and records disposals. */
function fakeRegistrar(refusedKeys: number[] = []) {
  const disposed: number[] = []
  const registered: PlatformChord[] = []
  setShortcutSupportForTest({ supported: true })
  setRegisterFnForTest((spec) => {
    if (refusedKeys.includes(spec.key)) return { ok: false, error: 'Another app already uses that shortcut, so it was not changed.' }
    registered.push(spec)
    return { ok: true, dispose: () => { disposed.push(spec.key) } }
  })
  return { disposed, registered }
}

test('a refused rebind keeps the old binding active and says why', () => {
  const { disposed } = fakeRegistrar([platformChord(process.platform, chord('mod+shift+l'))!.key])
  expect(applyShowWindowChord(chord('mod+shift+k')).ok).toBe(true)
  expect(showWindowState().active).toBe('mod+shift+k')
  const refused = applyShowWindowChord(chord('mod+shift+l'))
  expect(refused.ok).toBe(false)
  expect(refused.error).toContain('Another app')
  expect(showWindowState().active).toBe('mod+shift+k')
  expect(showWindowState().error).toContain('Another app')
  expect(disposed).toEqual([])
  // Clearing unregisters completely, with no restart.
  expect(applyShowWindowChord(null).ok).toBe(true)
  expect(showWindowState().active).toBeNull()
  expect(disposed).toHaveLength(1)
})

test('the switch unregisters without losing the chord, and a refused switch-on stays off', () => {
  const key = platformChord(process.platform, chord('mod+shift+k'))!.key
  const { disposed, registered } = fakeRegistrar()
  setCommandBinding(SHOW_WINDOW_COMMAND, 'mod+shift+k')
  expect(setShowWindowEnabled(true).ok).toBe(true)
  expect(showWindowState().active).toBe('mod+shift+k')
  expect(setShowWindowEnabled(false).ok).toBe(true)
  expect(showWindowState().enabled).toBe(false)
  expect(showWindowState().active).toBeNull()
  expect(disposed).toEqual([key])
  // While off, applying the saved chord registers nothing.
  expect(applyShowWindowChord(chord('mod+shift+k')).ok).toBe(true)
  expect(registered).toHaveLength(1)
  // Switching on when another app took the chord stays off, with a reason.
  fakeRegistrar([key])
  const refused = setShowWindowEnabled(true)
  expect(refused.ok).toBe(false)
  expect(showWindowState().enabled).toBe(false)
  expect(showWindowState().error).toContain('Another app')
  fakeRegistrar()
  expect(setShowWindowEnabled(true).ok).toBe(true)
})

test('recording pauses registration and ending it registers the saved chord again', () => {
  const { disposed, registered } = fakeRegistrar()
  setCommandBinding(SHOW_WINDOW_COMMAND, 'mod+shift+k')
  setShowWindowEnabled(true)
  expect(showWindowState().active).toBe('mod+shift+k')
  pauseShowWindowShortcut()
  expect(showWindowState().active).toBeNull()
  expect(disposed).toHaveLength(1)
  resumeShowWindowShortcut()
  expect(showWindowState().active).toBe('mod+shift+k')
  expect(registered).toHaveLength(2)
})
