// Bindable commands and their chords (#290; the recorder is Settings › Keyboard, #35).
// A command may ship without a default chord; the person's own binding then
// is the only one, and while the command's surface is showing it shadows any
// built-in chord it collides with (the window handler runs before the
// built-in shortcuts in `nav/keys.ts`, and consumes only then).
//
// Bindings persist in the UI state file (`koko.keybindings`, command id to
// chord string or null for explicitly unbound) so the settings recorder
// (#35) has one store to write. A chord reads `mod+shift+q`, `alt+q`, or a
// bare printable key like `q`; `mod` is ⌘ on macOS and Ctrl elsewhere, as
// every other shortcut in the app. `ctrl` is the exception: literal Control
// on every platform, for the reasoning-effort pair (#494), whose shipped
// chords must leave ⌘, (Settings) and the zoom chords free on macOS too.
import { useSyncExternalStore } from 'react'
import { load, save } from '../shell/persist.ts'
import { isAltGrText, isMacKeys, type KeyMods } from '../platform/keys.ts'

export interface Chord {
  key: string
  /** The platform primary: ⌘ on macOS, Ctrl elsewhere. */
  mod: boolean
  /** Literal Control on every platform; off macOS it is the same key as `mod`. */
  ctrl: boolean
  alt: boolean
  shift: boolean
}

export interface BindableCommand {
  id: string
  label: string
  /** The shipped chord, or null when the command is unbound until the person binds it. */
  defaultChord: string | null
  /** The shipped chord off macOS, when it differs there (open parent: Alt+Up). */
  /** The shipped chord off macOS, when it differs there. */
  defaultChordOffMac?: string
  /** Where the command acts, shown beside it in Settings › Keyboard. */
  context: string
  /** Context clause (`evaluateWhen`); the binding only fires while it holds. */
  when?: string
}

export const SELECTION_COMMANDS: readonly BindableCommand[] = [
  { id: 'cite-selection', label: 'Quote selection', defaultChord: null, context: 'Text selected', when: 'selection' },
  { id: 'save-selection-to-note', label: 'Save selection to note', defaultChord: null, context: 'Text selected', when: 'selection' },
  { id: 'start-side-chat-from-selection', label: 'Start side chat from selection', defaultChord: 'mod+shift+j', context: 'Text selected', when: 'selection' },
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
  // Show window (#741): a system-wide chord that raises the main window
  // from any app, registered with the OS (`shell/globalShortcut.ts`), so
  // it ships unassigned and only the person's own binding exists. Its
  // on/off switch and registration failures live beside this row in
  // Settings › Keyboard.
  { id: 'show-window', label: 'Show Koko window', defaultChord: null, context: 'System-wide' },
  { id: 'recent-thread-switcher', label: 'Switch to recent thread', defaultChord: 'mod+o', context: 'Everywhere' },
  // New chat (#35): mod+n ships as the default, so a person whose terminal
  // or window manager owns it can move it or unassign it. A focused terminal
  // off macOS keeps the shipped chord for its shell; an explicit binding is
  // the override that reaches the app (`nav/keys.ts`).
  { id: 'new-chat', label: 'New chat', defaultChord: 'mod+n', context: 'Everywhere' },
  // Search (#35): mod+k ships as the default, so a person whose terminal
  // or window manager owns it can move or unassign it. A focused terminal
  // off macOS keeps the shipped chord for its shell; an explicit binding
  // is the override that reaches the app (`nav/keys.ts`).
  { id: 'open-search', label: 'Search', defaultChord: 'mod+k', context: 'Everywhere' },
  // Settings (#35): mod+, ships as the default, so a person whose terminal
  // or window manager owns it can move it (Alt+, say) or unassign it. A
  // focused terminal off macOS keeps the shipped chord for its shell; an
  // explicit binding is the override that reaches the app (`nav/keys.ts`).
  { id: 'open-settings', label: 'Open Settings', defaultChord: 'mod+,', context: 'Everywhere' },
  // The escape from an unreadable custom theme (#270): works on any page, even with Settings or a sheet open.
  { id: 'reset-color-theme', label: 'Reset color theme', defaultChord: 'mod+alt+shift+0', context: 'Everywhere' },
  // The thread panel toggle (#35): mod+b ships as the default, so a person
  // whose terminal or window manager owns it can move or unassign it. A
  // focused terminal off macOS keeps the shipped chord for its shell; an
  // explicit binding is the override that reaches the app (`nav/keys.ts`).
  { id: 'toggle-thread-panel', label: 'Toggle thread panel', defaultChord: 'mod+b', context: 'Sidebar' },
  // The dock toggle (#35): mod+j ships as the default, so a person whose
  // terminal or window manager owns it can move or unassign it. A focused
  // terminal off macOS keeps the shipped chord for its shell; an explicit
  // binding is the override that reaches the app (`nav/keys.ts`).
  { id: 'toggle-dock', label: 'Toggle dock', defaultChord: 'mod+j', context: 'Thread' },
  // Antigravity swarm board: Alt+S matches Antigravity's own shortcut.
  { id: 'toggle-swarm', label: 'Toggle Swarm board', defaultChord: 'alt+s', context: 'Thread' },
  // Find in thread (#35): mod+f ships as the default, so a person whose
  // terminal or window manager owns it can move or unassign it. A focused
  // terminal keeps the shipped chord for its own find; an explicit binding
  // is the override that reaches the app (`find/keys.ts`). A file editor,
  // a document tab, and other pages keep their own find either way.
  { id: 'find-in-thread', label: 'Find in thread', defaultChord: 'mod+f', context: 'Thread' },
  // Attention triage (#35): mod+shift+a ships as the default, so a person
  // whose terminal or window manager owns it can move or unassign it. A
  // focused terminal off macOS keeps the shipped chord for its shell; an
  // explicit binding is the override that reaches the app (`nav/keys.ts`).
  { id: 'next-attention', label: 'Next thread needing attention', defaultChord: 'mod+shift+a', context: 'Everywhere' },
  // Copy link or path (#35): mod+shift+c ships as the default, so a person
  // whose terminal or window manager owns it can move or unassign it. Off
  // macOS the shipped chord is also the terminal copy chord and a terminal
  // selection still wins; a recorded chord is the explicit override that
  // reaches the app from a terminal (`nav/keys.ts`).
  { id: 'copy-surface', label: 'Copy link or path', defaultChord: 'mod+shift+c', context: 'Everywhere' },
  // Open parent thread (#35): mod+up ships on macOS and alt+up elsewhere,
  // so a person whose terminal or window manager owns it can move or
  // unassign it. Off macOS a focused terminal keeps the shipped Alt+Up for
  // its shell; an explicit binding is the override (`nav/keys.ts`).
  { id: 'open-parent-thread', label: 'Open parent thread', defaultChord: 'mod+up', defaultChordOffMac: 'alt+up', context: 'Thread' },
  // History (#35): mod+[ and mod+] ship on macOS; Alt+left and Alt+right
  // ship elsewhere, where Ctrl+[ is Escape in a terminal. A focused
  // terminal off macOS keeps the shipped Alt chords for its shell; an
  // explicit binding is the override that reaches the app (`nav/keys.ts`).
  { id: 'go-back', label: 'Go back', defaultChord: 'mod+[', defaultChordOffMac: 'alt+left', context: 'Everywhere' },
  { id: 'go-forward', label: 'Go forward', defaultChord: 'mod+]', defaultChordOffMac: 'alt+right', context: 'Everywhere' },
]

/** Cycling the open thread's tabs (#35): Control+Tab and Control+Shift+Tab
 *  ship as defaults on every platform, so a person whose terminal or window
 *  manager owns them can move or unassign them. The palette keeps its own
 *  Control+Tab step while it is open (`nav/paletteTabs.ts`). */
export const TAB_COMMANDS: readonly BindableCommand[] = [
  { id: 'next-tab', label: 'Next tab', defaultChord: 'ctrl+tab', context: 'Thread tabs' },
  { id: 'previous-tab', label: 'Previous tab', defaultChord: 'ctrl+shift+tab', context: 'Thread tabs' },
  // Reopen tab (#35): mod+shift+t ships as the default, so a person whose
  // terminal or window manager owns it can move or unassign it. Off macOS
  // the shipped chord still reaches the app from a focused terminal, and a
  // recorded chord is the explicit override (`nav/keys.ts`).
  { id: 'reopen-tab', label: 'Reopen tab', defaultChord: 'mod+shift+t', context: 'Thread tabs' },
  // Close tab (#35): mod+w ships as the default, so a person whose
  // terminal or window manager owns it can move or unassign it. Off macOS
  // a focused terminal keeps the shipped Ctrl+W for its shell; a recorded
  // chord is the explicit override (`nav/keys.ts`). On macOS the shipped
  // chord arrives as the window close request, which closes the tab only
  // while this binding still names it (`shell/CloseGuard.tsx`).
  { id: 'close-tab', label: 'Close tab', defaultChord: 'mod+w', context: 'Thread tabs' },
  // Close pane (#35): mod+shift+w ships as the default, so a person whose
  // terminal or window manager owns it can move or unassign it. Off macOS
  // the shipped chord still reaches the app from a focused terminal, and a
  // recorded chord is the explicit override (`nav/keys.ts`).
  { id: 'close-pane', label: 'Close pane', defaultChord: 'mod+shift+w', context: 'Thread tabs' },
  // Split right and down (#35): mod+\ and mod+shift+\ ship as defaults, so
  // a person whose terminal or window manager owns them can move or
  // unassign them. Off macOS a focused terminal keeps the shipped
  // Ctrl+\ for its shell, Ctrl+Shift+\ still reaches the app, and a
  // recorded chord is the explicit override (`nav/keys.ts`).
  { id: 'split-right', label: 'Split right', defaultChord: 'mod+\\', context: 'Thread tabs' },
  { id: 'split-down', label: 'Split down', defaultChord: 'mod+shift+\\', context: 'Thread tabs' },
  // Tab numbers (#35): mod+1 to mod+9 ship as defaults (the first is the
  // chat, the ninth is the last tab), so a person whose window manager owns
  // them can move or unassign each one. Off macOS a focused terminal keeps
  // a shipped Ctrl+number for its shell; a recorded chord is the explicit
  // override (`nav/keys.ts`).
  ...Array.from({ length: 9 }, (_, i) => ({ id: `tab-${i + 1}`, label: `Tab ${i + 1}`, defaultChord: `mod+${i + 1}`, context: 'Thread tabs' })),
]

/** Picking a space by number (#35): ctrl+1 to ctrl+9 ship on macOS and
 *  alt+1 to alt+9 elsewhere (Ctrl+number picks tabs there), the ninth
 *  picking the last space, so a person whose window manager owns them can
 *  move or unassign each one. A focused terminal keeps a shipped chord
 *  for its shell; a recorded chord is the explicit override
 *  (`spaces/keys.ts`). */
export const SPACE_COMMANDS: readonly BindableCommand[] = Array.from({ length: 9 }, (_, i) => ({
  id: `space-${i + 1}`,
  label: `Space ${i + 1}`,
  defaultChord: `ctrl+${i + 1}`,
  defaultChordOffMac: `alt+${i + 1}`,
  context: 'Spaces',
}))

/** Cycling focus areas (#35): F6 and Shift+F6 ship as defaults, so a person
 *  whose terminal or window manager owns them can move or unassign them.
 *  A focused terminal keeps the shipped chords; an explicit binding is the
 *  override that reaches the app from a terminal (`nav/keys.ts`). */
export const FOCUS_COMMANDS: readonly BindableCommand[] = [
  { id: 'next-area', label: 'Next area', defaultChord: 'f6', context: 'Everywhere' },
  { id: 'previous-area', label: 'Previous area', defaultChord: 'shift+f6', context: 'Everywhere' },
]

/** Interface size (#35): mod+=, mod+-, and mod+0 ship as defaults, so a
 *  person whose terminal or window manager owns them can move or unassign
 *  them. While Zoom in is uncustomized its shipped alias (mod+shift+=, the
 *  plus key) also zooms; a recorded or unassigned binding ends the alias.
 *  Off macOS a focused terminal keeps a freed shipped chord for its shell,
 *  and a recorded chord is the explicit override (`nav/keys.ts`). An open
 *  image keeps its own fixed zoom keys, which zoom the image, not the
 *  interface. */
export const VIEW_COMMANDS: readonly BindableCommand[] = [
  { id: 'zoom-in', label: 'Zoom in', defaultChord: 'mod+=', context: 'Everywhere' },
  { id: 'zoom-out', label: 'Zoom out', defaultChord: 'mod+-', context: 'Everywhere' },
  { id: 'actual-size', label: 'Actual size', defaultChord: 'mod+0', context: 'Everywhere' },
]

/** Stepping between user turns in the open thread: unbound until the person binds them, so no
 *  shipped chord can collide with composer editing keys. */
export const TURN_COMMANDS: readonly BindableCommand[] = [
  { id: 'previous-turn', label: 'Previous turn', defaultChord: null, context: 'Thread' },
  { id: 'next-turn', label: 'Next turn', defaultChord: null, context: 'Thread' },
]

/** Thread commands (#35, #50, #1): mark thread unread ships on
 *  mod+shift+u, so a person whose terminal or window manager owns it can
 *  move or unassign it. Toggling the open thread between read and unread,
 *  and settling or reopening it, ship unbound, so neither collides with a
 *  built-in chord; the person's own binding is the only one. */
/** Sidebar undo (#35): mod+z ships as the default, so a person whose
 *  terminal or window manager owns it can move or unassign it. Outside text
 *  editing it runs the newest sidebar action inside its five-second window
 *  (`nav/undo.ts`); a focused terminal off macOS keeps the shipped chord for
 *  its shell, and an explicit binding is the override (`nav/keys.ts`). */
export const THREAD_COMMANDS: readonly BindableCommand[] = [
  { id: 'undo-sidebar-action', label: 'Undo sidebar action', defaultChord: 'mod+z', context: 'Sidebar' },
  { id: 'rename-thread', label: 'Rename', defaultChord: 'f2', context: 'Thread list' },
  { id: 'mark-thread-unread', label: 'Mark thread unread', defaultChord: 'mod+shift+u', context: 'Thread' },
  // Snooze (#35): mod+shift+z ships as the default, so a person whose
  // terminal or window manager owns it can move or unassign it. Off macOS
  // the shipped chord already reaches the app from a focused terminal
  // (Ctrl+Shift is the window's there); a recorded chord is the explicit
  // override for chords a terminal would otherwise keep (`nav/keys.ts`).
  { id: 'snooze-thread', label: 'Snooze thread', defaultChord: 'mod+shift+z', context: 'Thread' },
  { id: 'toggle-thread-read', label: 'Toggle thread read/unread', defaultChord: null, context: 'Thread' },
  { id: 'settle-thread', label: 'Settle or reopen thread', defaultChord: null, context: 'Thread' },
]

/**
 * Composer commands (#35): stashing the draft ships on mod+shift+s,
 * editing the newest queued follow-up on mod+shift+e, sending the
 * oldest queued follow-up on mod+shift+enter, and steering a running
 * turn (or sending and advancing when nothing runs) on mod+enter, so a
 * person whose editor or window manager owns any of them can move or
 * unassign it. The composer handler (`Composer.tsx`) owns the surface
 * guards; a shipped default yields to an explicit binding on the same
 * chord.
 */
export const COMPOSER_COMMANDS: readonly BindableCommand[] = [
  { id: 'steer-or-send-and-advance', label: 'Steer or send and advance', defaultChord: 'mod+enter', context: 'Composer' },
  { id: 'stash-draft', label: 'Stash draft', defaultChord: 'mod+shift+s', context: 'Composer' },
  { id: 'edit-newest-queued', label: 'Edit newest queued follow-up', defaultChord: 'mod+shift+e', context: 'Composer' },
  { id: 'send-oldest-queued', label: 'Send oldest queued follow-up', defaultChord: 'mod+shift+enter', context: 'Composer' },
]

/** Reasoning effort (#494): Control+Shift+comma lowers and Control+Shift+period
 *  raises by one step on every platform, so ⌘, keeps Settings and the zoom
 *  chords stay free. The composer handler (`Composer.tsx`) owns the surface
 *  guards; the pair is listed and rebindable like every other command, and a
 *  shipped default yields to an explicit binding on the same chord. */
export const EFFORT_COMMANDS: readonly BindableCommand[] = [
  { id: 'lower-reasoning-effort', label: 'Lower reasoning effort', defaultChord: 'ctrl+shift+,', context: 'Composer' },
  { id: 'raise-reasoning-effort', label: 'Raise reasoning effort', defaultChord: 'ctrl+shift+.', context: 'Composer' },
]

/** Every command Settings › Keyboard lists, unassigned ones included (#35). */
export const BINDABLE_COMMANDS: readonly BindableCommand[] = [...SELECTION_COMMANDS, ...NAV_COMMANDS, ...TAB_COMMANDS, ...SPACE_COMMANDS, ...FOCUS_COMMANDS, ...VIEW_COMMANDS, ...TURN_COMMANDS, ...THREAD_COMMANDS, ...COMPOSER_COMMANDS, ...EFFORT_COMMANDS]

const COMMANDS = new Map(BINDABLE_COMMANDS.map((command) => [command.id, command]))

/**
 * The key a chord names, from a typed character: Shift turns the comma key
 * into `<` and the period key into `>` on many layouts, so both spellings
 * name the same key and the pair stays distinguishable (#494). Without
 * Shift, `<` and `>` are their own keys (some layouts type them bare).
 */
export function chordKeyName(key: string, shift: boolean): string {
  const name = key.toLowerCase()
  if (!shift) return name
  return name === '<' ? ',' : name === '>' ? '.' : name
}

/** Parse `mod+shift+q` / `ctrl+shift+,` / `alt+q` / `q`; null when the string names no chord. */
export function parseChord(text: string | null | undefined): Chord | null {
  if (!text) return null
  // The plus key is spelled with the separator itself, so a recorded
  // `mod+shift++` ends in a doubled plus: the last one is the key.
  const compact = text.trim().toLowerCase().replace(/\s*\+\s*/g, '+')
  let mods: string[]
  let rawKey: string
  if (compact === '+') {
    mods = []
    rawKey = '+'
  } else if (compact.endsWith('++')) {
    const head = compact.slice(0, -2)
    if (!head || head.endsWith('+')) return null
    mods = head.split('+')
    rawKey = '+'
  } else {
    const parts = compact.split('+').filter(Boolean)
    if (!parts.length) return null
    mods = parts.slice(0, -1)
    rawKey = parts[parts.length - 1]!
  }
  if (mods.some((mod) => !['mod', 'cmd', 'ctrl', 'alt', 'shift'].includes(mod))) return null
  if (['mod', 'cmd', 'ctrl', 'alt', 'shift'].includes(rawKey)) return null
  const shift = mods.includes('shift')
  return {
    key: chordKeyName(rawKey, shift),
    mod: mods.some((mod) => mod === 'mod' || mod === 'cmd'),
    ctrl: mods.includes('ctrl'),
    alt: mods.includes('alt'),
    shift,
  }
}

export function formatChord(chord: Chord): string {
  return [...(chord.mod ? ['mod'] : []), ...(chord.ctrl ? ['ctrl'] : []), ...(chord.alt ? ['alt'] : []), ...(chord.shift ? ['shift'] : []), chord.key].join('+')
}

/**
 * Whether two chords are the same press on this platform. Off macOS `mod`
 * and `ctrl` are both the Control key, so a shipped `ctrl+shift+,` and a
 * binding recorded there as `mod+shift+,` are one chord; on macOS ⌘ and ⌃
 * stay distinct.
 */
export function sameChord(a: Chord, b: Chord): boolean {
  if (a.key !== b.key || a.alt !== b.alt || a.shift !== b.shift) return false
  return isMacKeys() ? a.mod === b.mod && a.ctrl === b.ctrl : (a.mod || a.ctrl) === (b.mod || b.ctrl)
}

/**
 * Whether a key event is exactly this chord: modifiers exact, no extra
 * command key held. AltGr text off macOS never matches: Windows sends it as
 * Ctrl+Alt with the composed character, so a `mod+alt+…` binding would
 * otherwise steal a character the layout types (German AltGr+Q is `@`),
 * the same exclusion every built-in shortcut path already makes.
 */
export function chordMatches(chord: Chord, event: { key?: string | null; keyChar?: string | null; modifiers?: KeyMods }): boolean {
  if (!isMacKeys() && isAltGrText(event)) return false
  const m = event.modifiers
  if (!!m?.alt !== chord.alt || !!m?.shift !== chord.shift) return false
  if (isMacKeys() ? !!m?.cmd !== chord.mod || !!m?.ctrl !== chord.ctrl : !!m?.ctrl !== (chord.mod || chord.ctrl) || !!m?.cmd) return false
  // The reported key and the typed character can disagree on a shifted
  // punctuation key (`,` against `<`); either spelling names the key.
  return [event.key, event.keyChar].some((name) => !!name && chordKeyName(name, chord.shift) === chord.key)
}

/** The chord as key caps for `Kbd` (macOS glyphs; converted off macOS there). */
const KEY_CAPS: Record<string, string> = { enter: '↵', escape: '⎋', tab: '⇥', backspace: '⌫', delete: '⌦', up: '↑', down: '↓', left: '←', right: '→' }

export function chordCaps(chord: Chord): string[] {
  return [
    ...(chord.mod ? ['⌘'] : []),
    ...(chord.ctrl ? ['⌃'] : []),
    ...(chord.alt ? ['⌥'] : []),
    ...(chord.shift ? ['⇧'] : []),
    KEY_CAPS[chord.key] ?? (chord.key.length === 1 || /^f\d+$/.test(chord.key) ? chord.key.toUpperCase() : chord.key),
  ]
}

/**
 * The built-in chords a user binding can shadow (`nav/keys.ts`, the composer
 * chords, find). A binding that lands on one wins while its command's
 * surface is showing and yields everywhere else; the recorder (#35) uses
 * this to warn before saving. Chords whose spelling differs per platform
 * (focus-group arrows) stay out until a row can name both spellings, so no
 * platform gets a warning for a chord it does not use.
 */
export const BUILTIN_CHORDS: readonly { chord: string; label: string }[] = [
]

/** The built-in a chord collides with, if any. */
export function builtinCollision(chord: Chord): string | null {
  return BUILTIN_CHORDS.find((builtin) => sameChord(parseChord(builtin.chord)!, chord))?.label ?? null
}

const FUNCTION_KEY = /^f([1-9]|1[0-9]|2[0-4])$/
const MODIFIER_KEYS = new Set(['shift', 'alt', 'ctrl', 'control', 'cmd', 'command', 'meta', 'super', 'win'])

export interface ChordVerdict {
  ok: boolean
  /** Why the chord cannot be saved, when `ok` is false. */
  error?: string
  /** A saveable chord that still deserves a warning before it lands. */
  warning?: string
}

/**
 * Whether a recorded chord may be saved (#35): a modifier is required except
 * for function keys, so a binding can never silently stop a character from
 * typing. Alt alone over a printable key can compose text on some layouts,
 * so it saves only after its warning.
 */
export function validateChord(chord: Chord): ChordVerdict {
  if (MODIFIER_KEYS.has(chord.key)) return { ok: false, error: 'Press a key with the modifier, not the modifier alone.' }
  if (!chord.mod && !chord.ctrl && !chord.alt && !FUNCTION_KEY.test(chord.key)) {
    return { ok: false, error: chord.key.length === 1
      ? `That would stop “${chord.key.toUpperCase()}” from typing. Add a modifier, or use a function key.`
      : 'Add a modifier, or use a function key.' }
  }
  if (!chord.mod && !chord.ctrl && chord.alt && chord.key.length === 1) {
    return { ok: true, warning: `Alt+${chord.key.toUpperCase()} types a character on some keyboard layouts. This binding would take that keystroke instead.` }
  }
  return { ok: true }
}

/**
 * The chord a key event records, or null for a modifier press and for any
 * press the runtime matcher could never match, so recording never saves a
 * binding that cannot fire or that only steals typed text: the Windows /
 * Super key off macOS (the shell keeps it) and AltGr text combinations
 * there both read as null through `chordMatches`, with no layout signal
 * special-cased here. On macOS ⌘ records as `mod` and ⌃ as literal
 * `ctrl`, so the effort pair re-records as itself; off macOS Control is
 * the primary and records as `mod`, which `sameChord` still reads as the
 * shipped `ctrl` chord there. A shifted comma or period records under its
 * unshifted name (`chordKeyName`).
 */
export function chordFromEvent(event: { key?: string | null; keyChar?: string | null; modifiers?: KeyMods }): Chord | null {
  const raw = (event.key ?? '').toLowerCase()
  if (!raw || MODIFIER_KEYS.has(raw)) return null
  const m = event.modifiers
  const shift = !!m?.shift
  const chord: Chord = {
    key: chordKeyName(raw, shift),
    mod: isMacKeys() ? !!m?.cmd : !!m?.ctrl,
    ctrl: isMacKeys() ? !!m?.ctrl : false,
    alt: !!m?.alt,
    shift,
  }
  return chordMatches(chord, event) ? chord : null
}

/**
 * A `when` context clause: keys combined with `!`, `&&`, `||` and
 * parentheses (`terminalFocused && !paletteOpen`). Unknown keys and a
 * malformed clause evaluate false, never throw (#35).
 */
export function evaluateWhen(clause: string | undefined, context: Record<string, boolean>): boolean {
  if (!clause?.trim()) return true
  const matched = clause.match(/&&|\|\||!|\(|\)|[A-Za-z][\w.-]*/g)
  if (!matched || matched.join('') !== clause.replace(/\s+/g, '')) return false
  const tokens: string[] = matched
  let at = 0
  const peek = () => tokens[at]
  function primary(): boolean | null {
    const token = tokens[at++]
    if (token === '!') { const inner = primary(); return inner === null ? null : !inner }
    if (token === '(') { const inner = or(); if (inner === null || tokens[at++] !== ')') return null; return inner }
    if (token && /^[A-Za-z]/.test(token)) return context[token] ?? false
    return null
  }
  function and(): boolean | null {
    let value = primary()
    while (value !== null && peek() === '&&') { at++; const next = primary(); value = next === null ? null : value && next }
    return value
  }
  function or(): boolean | null {
    let value = and()
    while (value !== null && peek() === '||') { at++; const next = and(); value = next === null ? null : value || next }
    return value
  }
  const value = or()
  return value !== null && at === tokens.length ? value : false
}

// ---- the persisted bindings ----

type Bindings = Record<string, string | null>

const usableBinding = (value: unknown): boolean =>
  value === null || (typeof value === 'string' && parseChord(value) !== null)

/**
 * Keep only usable saved entries: a chord string that parses, or null for
 * explicitly unbound. Anything else (a hand-edited typo, a value of the
 * wrong type) is dropped so that command falls back to its shipped default
 * instead of breaking startup. Entries for commands this build does not
 * know yet are kept, so a newer default never overwrites a customization.
 */
export function sanitizeBindings(raw: unknown): Bindings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const clean: Bindings = {}
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null) clean[id] = null
    else if (typeof value === 'string' && parseChord(value)) clean[id] = formatChord(parseChord(value)!)
  }
  return clean
}

/**
 * The saved entries `sanitizeBindings` drops, by command id, so Settings can
 * name what was skipped instead of dropping it silently (#35). A saved value
 * that is not an object at all names the whole `koko.keybindings` entry.
 */
export function droppedBindingIds(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['koko.keybindings']
  return Object.entries(raw as Record<string, unknown>)
    .filter(([, value]) => !usableBinding(value))
    .map(([id]) => id)
}

const savedBindings = load<unknown>('koko.keybindings', {})
let bindings: Bindings = sanitizeBindings(savedBindings)
let droppedAtLoad = droppedBindingIds(savedBindings)
// Skipped entries stay in the file when another binding saves, so opening
// the config from the warning still shows the typo to fix. Binding or
// resetting that command, or resetting all, is what removes one.
let droppedRaw: Record<string, unknown> = savedBindings && typeof savedBindings === 'object' && !Array.isArray(savedBindings)
  ? Object.fromEntries(Object.entries(savedBindings as Record<string, unknown>).filter(([, value]) => !usableBinding(value)))
  : {}
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }
const persistBindings = () => save('koko.keybindings', { ...droppedRaw, ...bindings })
const forgetDropped = (id: string) => {
  delete droppedRaw[id]
  droppedAtLoad = droppedAtLoad.filter((dropped) => dropped !== id)
}

/** Saved entries skipped at startup because they did not parse; empty once dismissed. */
export const droppedBindings = (): readonly string[] => droppedAtLoad

/** Hide the skipped-entries warning for this session. The file is left as it is. */
export function dismissDroppedBindings() {
  if (!droppedAtLoad.length) return
  droppedAtLoad = []
  emit()
}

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
  const command = COMMANDS.get(id)
  return parseCached(!isMacKeys() && command?.defaultChordOffMac ? command.defaultChordOffMac : command?.defaultChord)
}

/** Bind (or, with null, explicitly unbind) a command. The recorder (#35) writes through here. */
export function setCommandBinding(id: string, chord: string | null) {
  bindings = { ...bindings, [id]: chord ? formatChord(parseChord(chord) ?? { key: chord, mod: false, ctrl: false, alt: false, shift: false }) : null }
  forgetDropped(id)
  persistBindings()
  emit()
}

/** The chord in force, live, for hints on the surface the command acts on. */
export function useCommandChord(id: string): Chord | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => commandChord(id),
  )
}

/** Whether the person has changed this command from its shipped default. */
export const isCustomized = (id: string): boolean => bindings[id] !== undefined

/** Forget one customization; the shipped default (or unassigned) returns. */
export function resetCommandBinding(id: string) {
  if (bindings[id] === undefined && droppedRaw[id] === undefined) return
  const next = { ...bindings }
  delete next[id]
  bindings = next
  forgetDropped(id)
  persistBindings()
  emit()
}

/** Forget every customization at once, skipped entries included. */
export function resetAllBindings() {
  if (!Object.keys(bindings).length && !Object.keys(droppedRaw).length) return
  bindings = {}
  droppedRaw = {}
  droppedAtLoad = []
  persistBindings()
  emit()
}

/** Another bindable command already holding this chord, if any. */
export function conflictingCommand(id: string, chord: Chord): BindableCommand | null {
  return BINDABLE_COMMANDS.find((command) => command.id !== id && commandChord(command.id) && sameChord(commandChord(command.id)!, chord)) ?? null
}

/**
 * A command the person explicitly bound to the chord this event presses,
 * other than the named commands: a shipped default yields to it (#494), so
 * a binding made before a default existed keeps its chord. Defaults never
 * claim through here; only the person's own bindings do.
 */
export function customChordClaim(event: { key?: string | null; keyChar?: string | null; modifiers?: KeyMods }, except: readonly string[]): BindableCommand | null {
  return BINDABLE_COMMANDS.find((command) => {
    if (except.includes(command.id) || !isCustomized(command.id)) return false
    const chord = commandChord(command.id)
    return !!chord && chordMatches(chord, event)
  }) ?? null
}

/** Move a chord to `id`: the command that held it becomes unassigned. */
export function moveBinding(id: string, chord: Chord) {
  const other = conflictingCommand(id, chord)
  if (other) setCommandBinding(other.id, null)
  setCommandBinding(id, formatChord(chord))
}

/**
 * Commands matching a settings search, unassigned ones included: label,
 * context, the chord in force, or the word "unassigned" all find a row.
 */
export interface ChordOwners {
  /** Bindable commands holding the chord, with whether the binding is the person's own. */
  commands: { command: BindableCommand; custom: boolean }[]
  /** Built-in shortcut labels holding the chord. */
  builtins: string[]
}

/**
 * Who holds a chord right now, for press-to-find in Settings › Keyboard:
 * bindable commands (custom or default) and built-ins alike. Both empty
 * means the chord is unassigned and free to record.
 */
export function chordOwners(chord: Chord): ChordOwners {
  return {
    commands: BINDABLE_COMMANDS
      .filter((command) => commandChord(command.id) && sameChord(commandChord(command.id)!, chord))
      .map((command) => ({ command, custom: isCustomized(command.id) })),
    builtins: BUILTIN_CHORDS.filter((builtin) => sameChord(parseChord(builtin.chord)!, chord)).map((builtin) => builtin.label),
  }
}

/**
 * The words a chord answers to in search: its stored spelling and its
 * platform label, with modifier names and symbols interchangeable. `mod`
 * answers to cmd, command and its symbol everywhere, and off macOS also to
 * ctrl, since Control is the primary key there and the label reads Ctrl.
 * A literal-Control chord answers to its `mod` spelling too, the way it
 * records off macOS.
 */
function chordSearchWords(chord: Chord): Set<string> {
  const words = new Set<string>([chord.key])
  if (chord.mod) {
    for (const word of ['mod', 'cmd', 'command', '⌘']) words.add(word)
    if (!isMacKeys()) for (const word of ['ctrl', 'control', '⌃']) words.add(word)
  }
  if (chord.ctrl) for (const word of ['mod', 'ctrl', 'control', '⌃']) words.add(word)
  if (chord.alt) for (const word of ['alt', 'option', 'opt', '⌥']) words.add(word)
  if (chord.shift) for (const word of ['shift', '⇧']) words.add(word)
  const keyWords: Record<string, string[]> = {
    enter: ['return', '↵', '↩'], escape: ['esc', '⎋'], tab: ['⇥'],
    backspace: ['⌫'], delete: ['⌦'], ',': ['comma'], '.': ['period'],
    up: ['↑'], down: ['↓'], left: ['←'], right: ['→'],
  }
  for (const word of keyWords[chord.key] ?? []) words.add(word)
  return words
}

/** Search words from a query: modifiers and keys in any order, joined by `+` or spaces, symbols included. */
function searchWords(query: string): string[] {
  return query.toLowerCase()
    .replace(/[⌘⌃⌥⇧↵↩⎋⇥⌫⌦↑↓←→]/g, (glyph) => ` ${glyph} `)
    .split(/[\s+]+/)
    .filter(Boolean)
}

/**
 * Whether a shortcut row matches a settings search: every word must name
 * part of the label or context, a modifier or key of the chord in force
 * (any order, names and symbols interchangeable), or "unassigned" when
 * the command has no chord.
 */
export function matchesShortcutSearch(label: string, context: string, chord: Chord | null, query: string): boolean {
  const words = searchWords(query)
  if (!words.length) return true
  const text = `${label} ${context}`.toLowerCase()
  const chordWords = chord ? chordSearchWords(chord) : new Set(['unassigned'])
  return words.every((word) => chordWords.has(word) || (word.length > 1 && text.includes(word)))
}

export function searchCommands(query: string): BindableCommand[] {
  if (!query.trim()) return [...BINDABLE_COMMANDS]
  return BINDABLE_COMMANDS.filter((command) =>
    matchesShortcutSearch(command.label, command.context, commandChord(command.id), query))
}

/** Re-render when any binding changes (the settings page lists them all). */
export function useKeybindings(): Bindings {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => bindings,
  )
}
