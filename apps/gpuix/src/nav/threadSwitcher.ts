// The recent-thread switcher (#553): a tap of its chord (⌘O by default,
// Ctrl+O elsewhere, rebindable in `keybindings.ts`) bounces to the previous
// thread; holding the chord's modifier previews the most-recently-used list
// (`recentThreads.ts`), repeated presses walk it, releasing the modifier
// opens the highlighted thread, and Escape cancels. A binding with no hold
// modifier (a bare key, or Shift alone) switches at once, since there is
// nothing to hold. ⌃Tab keeps cycling the open thread's tabs; this chord is
// separate, and a focused terminal yields it and nothing else (`keys.ts`).
//
// GPUIX forwards keystrokes but not bare modifier transitions, so the hold
// is watched by polling the modifier (`native/primaryModifier.ts`) where a
// reader exists, and by window key-up events where it does not (Linux).
import { useSyncExternalStore } from 'react'
import type { EventPayload } from '@gpuix/react'
import { observeModifier, type HoldModifier } from '../native/primaryModifier.ts'
import { isPrimary } from '../platform/keys.ts'
import { getState, subscribe, type StateThread } from '../state.ts'
import { openThread } from './history.ts'
import { chordMatches, commandChord, type Chord } from './keybindings.ts'
import { initialHighlight, recordRecentThread, stepHighlight, switcherEntries, type RecentThread } from './recentThreads.ts'
import { getNav, setNav } from './store.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'

export const SWITCHER_COMMAND = 'recent-thread-switcher'
/** A tap shorter than this never flashes the preview; holding past it shows the list. */
export const SWITCHER_SHOW_MS = 180

// ---- the remembered order ----

let recent: RecentThread[] = []

/** Note a thread being opened: it becomes the most recently used. */
export function recordThreadUse(entry: RecentThread) {
  recent = recordRecentThread(recent, entry)
}

export const recentThreads = (): readonly RecentThread[] => recent

let tracking = false
/** Remember every thread the reader opens, from the one on screen now. Called once by the app shell. */
export function startRecentThreadTracking() {
  if (tracking) return
  tracking = true
  let last = ''
  const note = () => {
    const { selectedId, selectedMachineId } = getState()
    const key = selectedId ? `${selectedMachineId ?? ''}:${selectedId}` : ''
    if (!selectedId || key === last) return
    last = key
    recordThreadUse({ id: selectedId, machineId: selectedMachineId })
  }
  note()
  subscribe(note)
}

/** The live thread behind an entry, or undefined when it was closed since use. */
export function resolveRecentThread(entry: RecentThread): StateThread | undefined {
  const state = getState()
  const listed = state.threads.find((thread) => thread.id === entry.id && (thread.machineId ?? '') === (entry.machineId ?? ''))
  if (listed) return listed
  const child = getNav().children[entry.id] as StateThread | undefined
  return child && (child.machineId ?? '') === (entry.machineId ?? '') ? child : undefined
}

function currentEntry(): RecentThread | null {
  const { selectedId, selectedMachineId } = getState()
  return selectedId ? { id: selectedId, machineId: selectedMachineId } : null
}

/** The entries a session would walk right now, current first, closed and archived already dropped. */
export function switcherList(): { entries: RecentThread[]; hasCurrent: boolean } {
  const current = currentEntry()
  const entries = switcherEntries(recent, current, resolveRecentThread)
  return { entries, hasCurrent: !!current && entries.some((entry) => entry.id === current.id && (entry.machineId ?? '') === (current.machineId ?? '')) }
}

// ---- the hold session ----

export interface SwitcherSession {
  entries: RecentThread[]
  index: number
  /** False during the tap window, before the preview earns its place on screen. */
  shown: boolean
  /** The first row is the thread on screen, rather than merely the most recent. */
  hasCurrent: boolean
}

let session: SwitcherSession | null = null
let hold: HoldModifier | null = null
let stopWatch: (() => void) | null = null
let showTimer: ReturnType<typeof setTimeout> | undefined
const listeners = new Set<() => void>()
const emit = () => { for (const listener of [...listeners]) listener() }

export const getSwitcherSession = (): SwitcherSession | null => session
export const switcherActive = (): boolean => session !== null

/** The preview session, live, for the overlay. */
export function useSwitcherSession(): SwitcherSession | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    getSwitcherSession,
  )
}

function endSession() {
  session = null
  hold = null
  stopWatch?.()
  stopWatch = null
  clearTimeout(showTimer)
  showTimer = undefined
  emit()
}

/** Open the highlighted thread, unless it closed or was archived while the preview was up. */
export function commitSwitcher() {
  const active = session
  if (!active) return
  const target = active.entries[active.index]
  endSession()
  if (!target) return
  const thread = resolveRecentThread(target)
  if (!thread || thread.status === 'archived') return
  setNav({ keyboardNav: true })
  openThread(target.id, target.machineId)
}

/** Leave the current thread untouched. */
export function cancelSwitcher() {
  if (session) endSession()
}

/** Highlight a row from the pointer; the release still decides, a click commits through `commitSwitcherAt`. */
export function highlightSwitcher(index: number) {
  if (!session || index < 0 || index >= session.entries.length || index === session.index) return
  session = { ...session, index, shown: true }
  emit()
}

export function commitSwitcherAt(index: number) {
  if (!session) return
  session = { ...session, index }
  commitSwitcher()
}

function step(delta: 1 | -1) {
  if (!session) return
  session = { ...session, index: stepHighlight(session.entries, session.index, delta), shown: true }
  emit()
}

/** Which modifier a chord holds on, or null when the binding switches at once (a bare key, Shift alone, or literal Control on macOS, which has no hold reader). */
export function holdModifierOf(chord: Chord): HoldModifier | null {
  if (chord.mod) return 'primary'
  if (chord.alt) return 'alt'
  return null
}

function modifierHeld(kind: HoldModifier, event: { modifiers?: EventPayload['modifiers'] }): boolean {
  return kind === 'primary' ? isPrimary(event.modifiers) : !!event.modifiers?.alt
}

/** Whether this key event is the switcher chord in force. */
export function isSwitcherChord(event: EventPayload): boolean {
  const chord = commandChord(SWITCHER_COMMAND)
  return !!chord && chordMatches(chord, event)
}

function begin(chord: Chord): boolean {
  const nav = getNav()
  if (nav.settingsOpen || nav.paletteOpen || nav.sessions || nav.archived || nav.handoff || nav.migrate || kitOverlayOpen()) return false
  const { entries, hasCurrent } = switcherList()
  const index = initialHighlight(entries, hasCurrent)
  if (index < 0) return true // Nowhere to go: the chord is still the switcher's, not the terminal's.
  hold = holdModifierOf(chord)
  if (!hold) {
    const target = entries[index]!
    setNav({ keyboardNav: true })
    openThread(target.id, target.machineId)
    return true
  }
  session = { entries, index, shown: false, hasCurrent }
  setNav({ keyboardNav: true })
  emit()
  showTimer = setTimeout(() => {
    if (session && !session.shown) { session = { ...session, shown: true }; emit() }
  }, SWITCHER_SHOW_MS)
  // A release the watch reports first (a tap that beat the poll, or the
  // window losing focus) settles the session the same way a later one does.
  let sawHeld = false
  stopWatch = observeModifier(hold, (held, blurred) => {
    if (!session) return
    if (held) { sawHeld = true; return }
    // A blur report before the hold was ever seen is a stale focus report,
    // not the reader leaving mid-hold; the watch keeps sampling either way.
    if (blurred && !sawHeld) return
    if (blurred) cancelSwitcher()
    else commitSwitcher()
  })
  return true
}

/** Bounce to the previous thread at once, as a tap does; the palette's way in. */
export function switchToPreviousThread(): boolean {
  const { entries, hasCurrent } = switcherList()
  const index = initialHighlight(entries, hasCurrent)
  if (index < 0) return false
  const target = entries[index]!
  setNav({ keyboardNav: true })
  openThread(target.id, target.machineId)
  return true
}

/**
 * The switcher's window keys, run before the built-in shortcuts (`keys.ts`).
 * True consumes the event. While a session is up it also owns Escape, Enter,
 * Tab and the arrows; any other key cancels the preview and falls through,
 * so ⌘K mid-hold still opens the palette instead of switching threads.
 */
export function handleSwitcherKeyDown(event: EventPayload): boolean {
  const chord = commandChord(SWITCHER_COMMAND)
  if (session) {
    if (chord && chordMatches(chord, event)) { step(1); return true }
    // The same key with Shift flipped walks back, without starting a session that way.
    if (chord && hold && event.key === chord.key && modifierHeld(hold, event) && !!event.modifiers?.shift !== chord.shift) { step(-1); return true }
    if (event.key === 'escape') { cancelSwitcher(); return true }
    if (event.key === 'enter') { commitSwitcher(); return true }
    if (event.key === 'tab') { step(event.modifiers?.shift ? -1 : 1); return true }
    if (event.key === 'down' || event.key === 'right') { step(1); return true }
    if (event.key === 'up' || event.key === 'left') { step(-1); return true }
    cancelSwitcher()
    return false
  }
  if (!chord || !chordMatches(chord, event)) return false
  return begin(chord)
}

/** Key-up settles a hold where no modifier reader exists: the modifier coming up is the release. */
export function handleSwitcherKeyUp(event: EventPayload): boolean {
  if (!session || !hold || modifierHeld(hold, event)) return false
  commitSwitcher()
  return true
}
