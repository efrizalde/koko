// Bindable commands and their chords (#290, ahead of the recorder in #35).
// A command may ship without a default chord; the person's own binding then
// is the only one, and while the command's surface is showing it shadows any
// built-in chord it collides with (the window handler runs before the
// built-in shortcuts in `nav/keys.ts`, and consumes only then).
//
// Bindings persist in the UI state file (`koko.keybindings`, command id to
// chord string or null for explicitly unbound) so the settings recorder
// (#35) has one store to write. A chord reads `mod+shift+q`, `alt+q`, or a
// bare printable key like `q`; `mod` is ⌘ on macOS and Ctrl elsewhere, as
// every other shortcut in the app.
import { useSyncExternalStore } from 'react'
import { load, save } from '../shell/persist.ts'
import { isOtherCommand, isPrimary, type KeyMods } from '../platform/keys.ts'

export interface Chord {
  key: string
  mod: boolean
  alt: boolean
  shift: boolean
}

export interface BindableCommand {
  id: string
  label: string
  /** The shipped chord, or null when the command is unbound until the person binds it. */
  defaultChord: string | null
}

export const SELECTION_COMMANDS: readonly BindableCommand[] = [
  { id: 'cite-selection', label: 'Quote selection', defaultChord: null },
  { id: 'save-selection-to-note', label: 'Save selection to note', defaultChord: null },
  { id: 'start-side-chat-from-selection', label: 'Start side chat from selection', defaultChord: 'mod+shift+j' },
]

/**
 * Navigation commands with a shipped chord (#553). The recent-thread
 * switcher's default is ⌘O (Ctrl+O elsewhere): free on every platform, and
 * clear of ⌃Tab, which cycles the open thread's tabs. Rebinding it here is
 * what makes the chord configurable like the selection commands; a binding
 * with no hold modifier (a bare key, or Shift alone) switches at once
 * instead of holding to preview (`nav/threadSwitcher.ts`).
 */
export const NAV_COMMANDS: readonly BindableCommand[] = [
  { id: 'recent-thread-switcher', label: 'Switch to recent thread', defaultChord: 'mod+o' },
]

const COMMANDS = new Map([...SELECTION_COMMANDS, ...NAV_COMMANDS].map((command) => [command.id, command]))

/** Parse `mod+shift+q` / `alt+q` / `q`; null when the string names no chord. */
export function parseChord(text: string | null | undefined): Chord | null {
  if (!text) return null
  const parts = text.toLowerCase().split('+').map((part) => part.trim()).filter(Boolean)
  if (!parts.length) return null
  const key = parts[parts.length - 1]!
  const mods = parts.slice(0, -1)
  if (mods.some((mod) => !['mod', 'cmd', 'ctrl', 'alt', 'shift'].includes(mod))) return null
  if (['mod', 'cmd', 'ctrl', 'alt', 'shift'].includes(key)) return null
  return {
    key,
    mod: mods.some((mod) => mod === 'mod' || mod === 'cmd' || mod === 'ctrl'),
    alt: mods.includes('alt'),
    shift: mods.includes('shift'),
  }
}

export function formatChord(chord: Chord): string {
  return [...(chord.mod ? ['mod'] : []), ...(chord.alt ? ['alt'] : []), ...(chord.shift ? ['shift'] : []), chord.key].join('+')
}

/** Whether a key event is exactly this chord: modifiers exact, the other command key never held. */
export function chordMatches(chord: Chord, event: { key?: string | null; modifiers?: KeyMods }): boolean {
  const m = event.modifiers
  if ((event.key ?? '').toLowerCase() !== chord.key) return false
  if (isOtherCommand(m)) return false
  return isPrimary(m) === chord.mod && !!m?.alt === chord.alt && !!m?.shift === chord.shift
}

/** The chord as key caps for `Kbd` (macOS glyphs; converted off macOS there). */
export function chordCaps(chord: Chord): string[] {
  return [
    ...(chord.mod ? ['⌘'] : []),
    ...(chord.alt ? ['⌥'] : []),
    ...(chord.shift ? ['⇧'] : []),
    chord.key.length === 1 ? chord.key.toUpperCase() : chord.key,
  ]
}

/**
 * The built-in chords a user binding can shadow (`nav/keys.ts`, the composer
 * chords, find, zoom). A binding that lands on one wins while its command's
 * surface is showing and yields everywhere else; the recorder (#35) uses
 * this to warn before saving.
 */
export const BUILTIN_CHORDS: readonly { chord: string; label: string }[] = [
  { chord: 'mod+n', label: 'New chat' },
  { chord: 'mod+b', label: 'Thread panel' },
  { chord: 'mod+k', label: 'Search' },
  { chord: 'mod+j', label: 'Dock' },
  { chord: 'mod+,', label: 'Settings' },
  { chord: 'mod+w', label: 'Close tab' },
  { chord: 'mod+shift+w', label: 'Close pane' },
  { chord: 'mod+shift+t', label: 'Reopen tab' },
  { chord: 'mod+shift+u', label: 'Mark unread' },
  { chord: 'mod+shift+a', label: 'Next thread needing attention' },
  { chord: 'mod+shift+c', label: 'Copy link or path' },
  { chord: 'mod+o', label: 'Switch to recent thread' },
  { chord: 'mod+\\', label: 'Split' },
  { chord: 'mod+shift+\\', label: 'Split vertically' },
  { chord: 'mod+[', label: 'Back' },
  { chord: 'mod+]', label: 'Forward' },
  { chord: 'mod+up', label: 'Open parent thread' },
  { chord: 'mod+enter', label: 'Steer or send and advance' },
  { chord: 'mod+shift+enter', label: 'Send oldest queued follow-up' },
  { chord: 'mod+shift+s', label: 'Stash draft' },
  { chord: 'mod+shift+e', label: 'Edit newest queued follow-up' },
  { chord: 'mod+f', label: 'Find in thread' },
  { chord: 'mod+=', label: 'Zoom in' },
  { chord: 'mod+-', label: 'Zoom out' },
  { chord: 'mod+0', label: 'Actual size' },
  ...Array.from({ length: 9 }, (_, i) => ({ chord: `mod+${i + 1}`, label: `Tab ${i + 1}` })),
]

/** The built-in a chord collides with, if any. */
export function builtinCollision(chord: Chord): string | null {
  const text = formatChord(chord)
  return BUILTIN_CHORDS.find((builtin) => builtin.chord === text)?.label ?? null
}

// ---- the persisted bindings ----

type Bindings = Record<string, string | null>
let bindings: Bindings = load<Bindings>('koko.keybindings', {})
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }

const parsed = new Map<string, Chord | null>()
const parseCached = (text: string | null | undefined): Chord | null => {
  const key = text ?? ''
  if (!parsed.has(key)) parsed.set(key, parseChord(text))
  return parsed.get(key) ?? null
}

/** The chord in force for a command: the person's binding, else the shipped default. */
export function commandChord(id: string): Chord | null {
  const bound = bindings[id]
  if (bound !== undefined) return parseCached(bound)
  return parseCached(COMMANDS.get(id)?.defaultChord)
}

/** Bind (or, with null, explicitly unbind) a command. The recorder (#35) writes through here. */
export function setCommandBinding(id: string, chord: string | null) {
  bindings = { ...bindings, [id]: chord ? formatChord(parseChord(chord) ?? { key: chord, mod: false, alt: false, shift: false }) : null }
  save('koko.keybindings', bindings)
  emit()
}

/** The chord in force, live, for hints on the surface the command acts on. */
export function useCommandChord(id: string): Chord | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => commandChord(id),
  )
}
