import { closeFocusedPane, cycleTabs, focusGroupToward, numberTab, reopenTab, splitActive } from '../tabs/open.ts'
import { paneRects } from '../split/Workspace.tsx'
// Window shortcuts (`App.tsx` `useHotkey` + `state/navigation.ts`): F6 / Shift+F6 cycle the workspace's
// focus areas (sidebar, conversation, composer, dock; Settings: section list, content), ⌘N new chat (rebindable in Settings),
// ⌘B thread panel (rebindable in Settings), ⌘K search (rebindable in Settings), ⌘[ / ⌘] back and forward (rebindable in Settings), ⌘↑ a subagent's
// parent (rebindable in Settings), ⌘, Settings (rebindable in Settings), ⌘J the dock (rebindable in Settings), ⌘O the recent-thread switcher (tap for the previous thread, hold ⌘ to preview the
// most-recently-used list, release to open; rebindable, `nav/threadSwitcher.ts`), ⌘⇧U mark the open thread unread (rebindable in Settings), ⌘⇧Z snooze the open thread (rebindable in Settings), ⌘Z undo the newest sidebar action (outside text editing, rebindable in Settings), ⌘⇧A the next thread
// needing attention (rebindable in Settings, `nav/attention.ts`), ⌘⇧C copy the active surface's link
// or path (rebindable in Settings, #332, `nav/copySurface.ts`: a text selection wins, then the dock
// or pulls page when they hold focus, else the focused tab). In-thread tabs (ADE-54): ⌘1 the chat, ⌘2–⌘9 the tabs (⌘9 the
// last), ⌃Tab / ⌃⇧Tab cycle, ⌘W closes the tab (never the thread, rebindable in Settings; on a split's chat
// tab, the pane), ⌘⇧W closes the focused pane (rebindable in Settings), ⌘⇧T reopens the last closed one (rebindable in Settings),
// ⌘\ / ⌘⇧\ move the tab into a new group (on the chat: a second thread pane; rebindable in Settings), ⌘⌥←/→/↑/↓ (Alt+Shift+arrows off
// macOS, `isFocusGroupModifier`) focus the next group. They work while typing, like the desktop's
// `allowInInput`. Nothing they change animates: they set `keyboardNav` first.
//
// Off macOS ⌘ is Ctrl (`platform/keys.ts`), with these exceptions: back and forward are Alt+← / Alt+→ (Ctrl+[ is Escape
// in a terminal), a subagent's parent is Alt+↑. While a terminal has focus there, Ctrl+key without Shift and Alt+key
// belong to its shell (Ctrl+C, Ctrl+K, Ctrl+W, Alt+← word left…), so no window shortcut or handler takes them, except the
// recent-thread switcher chord itself; Ctrl+Tab,
// Alt+Shift+arrows and the Ctrl+Shift shortcuts still work there.
//
// Interface size (#292, `shell/uiZoom.ts`): ⌘+ (⌘= and ⌘⇧=), ⌘−, ⌘0 zoom in, out and to actual size, everywhere, also
// with a focused terminal off macOS (Ctrl+= Ctrl+− Ctrl+0 are the window's there, as in Windows Terminal), rebindable in
// Settings. The plus alias stands only while Zoom in keeps its shipped chord. An open image
// takes the fixed chords for its own zoom first (`ImageMorph.tsx`, `motion/zoomController.ts`).
//
// Composer chords (`Composer.tsx`, `composer/sendAdvance.ts`): ↵ sends (queues behind a running turn), ⌘↵ steers a
// running turn and, with nothing running, sends and advances (#256: a new chat starts in the background and leaves
// a fresh draft; an idle thread opens the next thread in sidebar order; rebindable in Settings), ⌘⇧↵ sends the
// oldest queued follow-up now (rebindable in Settings), ⌘⇧S stashes the draft (rebindable in Settings), ⌘⇧E
// edits the newest queued follow-up (rebindable in Settings). Reasoning effort steps with ⌃⇧, / ⌃⇧. on every
// platform (#494, `Composer.tsx`): a window handler there, so it stands down for terminals, previews, and
// other text fields, and the shipped pair yields to an explicit binding on the same chord.
//
// `main.tsx` passes `onWindowKeyDown` to `render()`. Other surfaces can add
// their own window shortcuts with `addWindowKeyHandler`; a handler that returns
// true has consumed the event.
import type { EventPayload } from '@gpuix/react'
import { closeFocusedTab, getDock, setDock, toggleDock } from '../dock/store.ts'
import { readSwarmEntry } from '../dock/swarmStore.ts'
import { closeActiveNoteTab, cycleNoteTabs, notesTabsInView, numberNoteTab, reopenNoteTab } from '../notes/store.ts'
import { getFocusedPaneId, getState, set } from '../state.ts'
import { goBack, goForward, newThread, openThread } from './history.ts'
import { goToNextAttention, markThreadUnread, toggleThreadRead } from './attention.ts'
import { toggleThreadSettled } from './actions.ts'
import { chordMatches, commandChord, isCustomized } from './keybindings.ts'
import { getNav, setNav } from './store.ts'
import { isAltOnly, isFocusGroupModifier, isMacKeys, isOtherCommand, isPrimary, isPrimaryChord } from '../platform/keys.ts'
import { terminalHasFocus } from '../terminal/focus.ts'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { cycleFocusRegion } from './focusRegions.ts'
import { copyActiveSurface } from './copySurfaceAction.ts'
import { showDialog } from '../dialogs/store.ts'
import { editableHasFocus } from '../platform/editableFocus.ts'
import { runLatestUndo } from './undo.ts'
import { renameThreadRow } from '../sidebar/renameThread.ts'
import { getFind } from '../find/store.ts'
import { editorHasFocus } from '../dock/editorFocus.ts'
import { dialogOpen } from '../dialogs/store.ts'
import { navDialogOpen, navMenuOpen } from './overlayState.ts'
import { handleSwitcherKeyDown, handleSwitcherKeyUp, isSwitcherChord, switcherActive } from './threadSwitcher.ts'
import { resetZoom, zoomIn, zoomKey, zoomOut } from '../shell/uiZoom.ts'
import { resetThemesToDefault } from '../theme/store.ts'
import { toast } from '../shell/toasts.tsx'

type Handler = (event: EventPayload) => boolean | void
const handlers = new Set<Handler>()

export function addWindowKeyHandler(handler: Handler): () => void {
  handlers.add(handler)
  return () => handlers.delete(handler)
}

/** The selected thread's parent, when it is a provider subagent (`openParentShortcut`). */
function subagentParent(): string | null {
  const id = getState().selectedId
  if (!id) return null
  const thread = getNav().children[id] ?? getState().threads.find((t) => t.id === id) ?? getState().open.thread
  return thread?.subagent && thread.parent_thread_id ? thread.parent_thread_id : null
}

type Arrow = 'left' | 'right' | 'up' | 'down'
const ARROWS = new Set<string>(['left', 'right', 'up', 'down'])

/** The tab cycle direction a press means, from the recorded chords (⌃Tab and
 *  ⌃⇧Tab by default, rebindable in Settings), or 0. A bare hand-edited chord
 *  does not steal typing in an editable field. */
function tabCycleDirection(event: EventPayload): number {
  const next = commandChord('next-tab')
  const previous = commandChord('previous-tab')
  const direction = next && chordMatches(next, event) ? 1 : previous && chordMatches(previous, event) ? -1 : 0
  if (!direction) return 0
  const chord = direction > 0 ? next! : previous!
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return 0
  return direction
}

/** The tab shortcuts that are not ⌘-only: the recorded tab chords cycle, ⌘⌥ arrows (Alt+Shift off macOS) move between groups. */
function tabShortcut(event: EventPayload): boolean {
  const m = event.modifiers
  const nav = getNav()
  if (notesTabsInView()) {
    const direction = tabCycleDirection(event)
    return direction ? cycleNoteTabs(direction > 0 ? 1 : -1) : false
  }
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const direction = tabCycleDirection(event)
  if (direction) return cycleTabs(direction)
  if (isFocusGroupModifier(m) && ARROWS.has(event.key ?? '')) return focusGroupToward(event.key as Arrow, paneRects())
  return false
}

/** Back and forward (#35): mod+[ and mod+] by default on macOS, Alt+left
 *  and Alt+right elsewhere, rebindable in Settings. They act exactly where
 *  the fixed chords did (the palette keeps its keys, Back closes Settings,
 *  Forward stands down there), surface handlers still run first, and a bare
 *  hand-edited chord does not steal typing. */
function historyShortcut(event: EventPayload): boolean {
  const nav = getNav()
  for (const [id, move] of [['go-back', goBack], ['go-forward', goForward]] as const) {
    const chord = commandChord(id)
    if (!chord || !chordMatches(chord, event)) continue
    if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
    if (nav.paletteOpen) return false
    move()
    return true
  }
  return false
}

/** Open parent thread (#35): ⌘↑ on macOS, Alt+↑ elsewhere by default,
 *  rebindable in Settings. It acts exactly where the fixed chord did (home
 *  page, outside Settings, consumed only when a parent opens), and a bare
 *  hand-edited chord does not steal typing. */
function parentShortcut(event: EventPayload): boolean {
  const chord = commandChord('open-parent-thread')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  const nav = getNav()
  if (nav.settingsOpen || nav.page !== 'home') return false
  const parent = subagentParent()
  if (!parent) return false
  openThread(parent)
  return true
}

/**
 * F6 / Shift+F6 cycle focus through the workspace's areas (sidebar,
 * conversation, composer, dock; in Settings, its section list and content).
 * A focused terminal keeps the shipped F6 pair for its own program (a
 * recorded chord is the explicit override), and an open dialog or
 * palette keeps focus inside itself.
 */
function regionShortcut(event: EventPayload): boolean {
  const next = commandChord('next-area')
  const previous = commandChord('previous-area')
  const direction = next && chordMatches(next, event) ? 1 : previous && chordMatches(previous, event) ? -1 : 0
  if (!direction) return false
  const chord = direction > 0 ? next! : previous!
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  // A terminal keeps the shipped F6 pair for its own program; recording a
  // different chord in Settings is the explicit override that reaches here.
  if (terminalHasFocus() && !isCustomized(direction > 0 ? 'next-area' : 'previous-area')) return false
  if (kitOverlayOpen()) return false
  const nav = getNav()
  if (nav.paletteOpen || nav.sessions || nav.archived || nav.handoff || nav.migrate) return false
  return cycleFocusRegion(direction)
}

/**
 * Rename (F2 by default, rebindable in Settings) renames the open thread
 * (#771): re-clicking its sidebar row returns
 * focus to the composer, so the row's own F2 handler no longer sees the key.
 * A focused terminal keeps F2 for its program, as do the find bar, a file
 * editor, and any open menu or dialog.
 */
function renameShortcut(event: EventPayload): boolean {
  const chord = commandChord('rename-thread')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen || nav.sessions || nav.archived || nav.handoff || nav.migrate) return false
  if ((terminalHasFocus() && !isCustomized('rename-thread')) || editorHasFocus() || kitOverlayOpen() || navMenuOpen() || navDialogOpen() || dialogOpen()) return false
  if (getFind(getFocusedPaneId())) return false
  const id = getState().selectedId
  return !!id && renameThreadRow(id)
}

/** Interface size (#35): mod+=, mod+-, and mod+0 by default, rebindable in
 *  Settings. It acts exactly where the fixed chords did (everywhere, a
 *  focused terminal off macOS included while the shipped chord stands),
 *  surface handlers still run first so an open image zooms itself, and a
 *  bare hand-edited chord does not steal typing. The shipped plus alias
 *  (mod+shift+=) stands only while Zoom in is uncustomized, so moving or
 *  unassigning it frees both spellings. */
function zoomShortcut(event: EventPayload): boolean {
  for (const [id, run] of [['zoom-in', zoomIn], ['zoom-out', zoomOut], ['actual-size', resetZoom]] as const) {
    const chord = commandChord(id)
    if (!chord || !chordMatches(chord, event)) continue
    if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
    run()
    return true
  }
  if (!isCustomized('zoom-in') && zoomKey(event) === 'in') { zoomIn(); return true }
  return false
}

/** The zoom command whose shipped chord this press is, while that command
 *  still stands on its default, or null. A freed shipped chord belongs to
 *  a focused terminal off macOS again. */
function shippedZoomId(event: EventPayload): string | null {
  const key = zoomKey(event)
  const id = key === 'in' ? 'zoom-in' : key === 'out' ? 'zoom-out' : key === 'reset' ? 'actual-size' : null
  return id && !isCustomized(id) ? id : null
}

/** Off macOS, while a terminal has focus: Ctrl+key without Shift (but not Ctrl+Tab or a zoom chord) and Alt+key are the shell's. */
function terminalOwns(event: EventPayload): boolean {
  // The switcher chord itself is the window's even in a terminal (#553), and
  // so are the keys that walk or settle its preview while it is up. A recorded
  // tab chord is the explicit override that reaches the app from a terminal;
  // the shipped ⌃Tab pair already does, through the tab exemption below.
  if (switcherActive() || isSwitcherChord(event)) return false
  const tabDirection = tabCycleDirection(event)
  if (tabDirection && isCustomized(tabDirection > 0 ? 'next-tab' : 'previous-tab')) return false
  const newChat = commandChord('new-chat')
  if (newChat && isCustomized('new-chat') && chordMatches(newChat, event)) return false
  const search = commandChord('open-search')
  if (search && isCustomized('open-search') && chordMatches(search, event)) return false
  const settings = commandChord('open-settings')
  if (settings && isCustomized('open-settings') && chordMatches(settings, event)) return false
  const panel = commandChord('toggle-thread-panel')
  if (panel && isCustomized('toggle-thread-panel') && chordMatches(panel, event)) return false
  const dock = commandChord('toggle-dock')
  if (dock && isCustomized('toggle-dock') && chordMatches(dock, event)) return false
  const swarm = commandChord('toggle-swarm')
  if (swarm && isCustomized('toggle-swarm') && chordMatches(swarm, event)) return false
  const snooze = commandChord('snooze-thread')
  if (snooze && isCustomized('snooze-thread') && chordMatches(snooze, event)) return false
  for (const id of ['go-back', 'go-forward']) {
    const chord = commandChord(id)
    if (chord && isCustomized(id) && chordMatches(chord, event)) return false
  }
  const undo = commandChord('undo-sidebar-action')
  if (undo && isCustomized('undo-sidebar-action') && chordMatches(undo, event)) return false
  const find = commandChord('find-in-thread')
  if (find && isCustomized('find-in-thread') && chordMatches(find, event)) return false
  const markUnread = commandChord('mark-thread-unread')
  if (markUnread && isCustomized('mark-thread-unread') && chordMatches(markUnread, event)) return false
  const attention = commandChord('next-attention')
  if (attention && isCustomized('next-attention') && chordMatches(attention, event)) return false
  const reopen = commandChord('reopen-tab')
  if (reopen && isCustomized('reopen-tab') && chordMatches(reopen, event)) return false
  const closeTab = commandChord('close-tab')
  if (closeTab && isCustomized('close-tab') && chordMatches(closeTab, event)) return false
  const closePane = commandChord('close-pane')
  if (closePane && isCustomized('close-pane') && chordMatches(closePane, event)) return false
  const copySurface = commandChord('copy-surface')
  if (copySurface && isCustomized('copy-surface') && chordMatches(copySurface, event)) return false
  const parent = commandChord('open-parent-thread')
  if (parent && isCustomized('open-parent-thread') && chordMatches(parent, event)) return false
  for (const id of ['split-right', 'split-down']) {
    const split = commandChord(id)
    if (split && isCustomized(id) && chordMatches(split, event)) return false
  }
  for (let n = 1; n <= 9; n++) {
    const space = commandChord(`space-${n}`)
    if (space && isCustomized(`space-${n}`) && chordMatches(space, event)) return false
    const tab = commandChord(`tab-${n}`)
    if (tab && isCustomized(`tab-${n}`) && chordMatches(tab, event)) return false
  }
  for (const id of ['zoom-in', 'zoom-out', 'actual-size']) {
    const zoom = commandChord(id)
    if (zoom && isCustomized(id) && chordMatches(zoom, event)) return false
  }
  if (isMacKeys() || !terminalHasFocus()) return false
  const m = event.modifiers
  return (isPrimaryChord(m) && event.key !== 'tab' && !shippedZoomId(event)) || isAltOnly(m)
}

/** Tab numbers (#35): mod+1 to mod+9 by default, rebindable in Settings.
 *  They act exactly where the fixed chords did, on the home page outside
 *  Settings and the palette, and a bare hand-edited chord does not steal
 *  typing. Consumed only when a tab actually opens. */
function numberTabShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  for (let n = 1; n <= 9; n++) {
    const chord = commandChord(`tab-${n}`)
    if (!chord || !chordMatches(chord, event)) continue
    if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
    return numberTab(n)
  }
  return false
}

function shortcut(event: EventPayload): boolean {
  const m = event.modifiers
  if (!isPrimary(m) || isOtherCommand(m) || m?.alt) return false
  const key = event.key
  const nav = getNav()
  const home = nav.page === 'home' && !nav.settingsOpen
  const notes = notesTabsInView()
  if (m?.shift) return false
  if (notes && key && /^[1-9]$/.test(key)) return numberNoteTab(Number(key))
  return false
}

/** New chat (#35): mod+n by default, rebindable in Settings. It acts
 *  exactly where the fixed chord did (any page, and it closes Settings and
 *  the palette), surface handlers still run first so Notes keeps its own
 *  chord, and a bare hand-edited chord does not steal typing. */
function newChatShortcut(event: EventPayload): boolean {
  const chord = commandChord('new-chat')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  setNav({ settingsOpen: false, paletteOpen: false })
  newThread()
  return true
}

/** Search (#35): mod+k by default, rebindable in Settings. It toggles the
 *  palette exactly where the fixed chord did (any page, open or closed),
 *  surface handlers still run first, and a bare hand-edited chord does not
 *  steal typing. */
function searchShortcut(event: EventPayload): boolean {
  const chord = commandChord('open-search')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  setNav({ paletteOpen: !getNav().paletteOpen })
  return true
}

/** Reset color theme (#270): back to the default theme in both modes, from anywhere, so a broken theme is always escapable. */
function themeResetShortcut(event: EventPayload): boolean {
  const chord = commandChord('reset-color-theme')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  if (resetThemesToDefault()) toast.success('Color theme reset to the default')
  return true
}

/** Open Settings (#35): mod+, by default, rebindable in Settings. It acts
 *  exactly where the fixed chord did (any page, and it closes the palette),
 *  surface handlers still run first so an editor keeps its own chord, and a
 *  bare hand-edited chord does not steal typing. */
function settingsShortcut(event: EventPayload): boolean {
  const chord = commandChord('open-settings')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  setNav({ settingsOpen: true, paletteOpen: false })
  return true
}

/** The thread panel toggle (#35): mod+b by default, rebindable in Settings.
 *  It acts exactly where the fixed chord did (the pulls page peeks the
 *  panel, notes, usage, and Settings keep their layout), surface handlers
 *  still run first so an editor keeps its own chord, and a bare
 *  hand-edited chord does not steal typing. */
function panelShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.settingsOpen || nav.page === 'notes' || nav.page === 'usage') return false
  const chord = commandChord('toggle-thread-panel')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  if (nav.page === 'pulls') setNav({ pullsPeek: !nav.pullsPeek, panelInstant: true })
  else {
    setNav({ panelInstant: true })
    set({ sidebarOpen: !getState().sidebarOpen })
  }
  return true
}

/** The dock toggle (#35): mod+j by default, rebindable in Settings. It
 *  acts on the home page outside Settings, exactly where the fixed chord
 *  did, and a bare hand-edited chord does not steal typing. */
function dockShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.settingsOpen || nav.page !== 'home') return false
  const chord = commandChord('toggle-dock')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  toggleDock(true)
  return true
}

/** Toggle the Antigravity Swarm dock tab (Alt+S by default), only when the focused thread has a swarm. */
function swarmShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.settingsOpen || nav.page !== 'home' || nav.paletteOpen) return false
  const chord = commandChord('toggle-swarm')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  const id = getState().selectedId
  if (!id) return false
  const machine = getState().selectedMachineId
  if (!readSwarmEntry(id, machine).swarm) return false
  const current = getDock(id, machine)
  if (current.open && current.tab === 'swarm') {
    setDock(id, { open: false, instant: true }, machine)
  } else {
    setDock(id, { open: true, tab: 'swarm', tabs: current.tabs.includes('swarm') ? current.tabs : [...current.tabs, 'swarm'], instant: true }, machine)
  }
  return true
}

/** Split right and down (#35): mod+\ and mod+shift+\ by default,
 *  rebindable in Settings. They act exactly where the fixed chords did,
 *  on the home page outside Settings and the palette, and a bare
 *  hand-edited chord does not steal typing. The press is consumed on
 *  that surface even at the split limit, as the fixed chords were. */
function splitShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const right = commandChord('split-right')
  const down = commandChord('split-down')
  const direction = right && chordMatches(right, event) ? 'horizontal' : down && chordMatches(down, event) ? 'vertical' : null
  if (!direction) return false
  const chord = direction === 'horizontal' ? right! : down!
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  splitActive(direction)
  return true
}

/** Snooze (#35): mod+shift+z by default, rebindable in Settings. It acts
 *  exactly where the fixed chord did (the home page outside Settings and
 *  the palette, on the open thread), and a bare hand-edited chord does not
 *  steal typing. */
function snoozeShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const chord = commandChord('snooze-thread')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  const id = getState().selectedId
  if (!id) return false
  showDialog({ kind: 'snooze', threadId: id })
  return true
}

/** Sidebar undo (#35, #47): mod+z by default, rebindable in Settings.
 *  Text editing keeps its own undo, and the chord is consumed only when
 *  an action actually undoes. */
function undoShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const chord = commandChord('undo-sidebar-action')
  if (!chord || !chordMatches(chord, event)) return false
  if (editableHasFocus()) return false
  return runLatestUndo()
}

/** Mark thread unread (#35): mod+shift+u by default, rebindable in
 *  Settings. It acts exactly where the fixed chord did, on the open thread
 *  on the home page outside Settings and the palette, and a bare
 *  hand-edited chord does not steal typing. */
function markUnreadShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const chord = commandChord('mark-thread-unread')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  const id = getState().selectedId
  if (!id) return false
  markThreadUnread(id)
  return true
}

/** The assignable read/unread toggle (#50): unbound by default; a bound chord
 *  acts on the open thread on the same surface as the built-in mark-unread
 *  chord, and is consumed only when the marker actually flips. */
function toggleReadShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const chord = commandChord('toggle-thread-read')
  if (!chord || !chordMatches(chord, event)) return false
  const id = getState().selectedId
  return !!id && toggleThreadRead(id)
}

/** The assignable settle/reopen toggle (#1): unbound by default; a bound
 *  chord acts on the open thread like the palette entry, and is consumed
 *  only when the thread can actually settle or reopen. */
function settleShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const chord = commandChord('settle-thread')
  if (!chord || !chordMatches(chord, event)) return false
  const id = getState().selectedId
  const thread = id ? getState().threads.find((t) => t.id === id) : undefined
  return !!thread && toggleThreadSettled(thread)
}

/** Next thread needing attention (#35): mod+shift+a by default, rebindable
 *  in Settings. It acts exactly where the fixed chord did, on the home page
 *  outside Settings and the palette, and a bare hand-edited chord does not
 *  steal typing. Consumed only when a thread actually opens. */
function nextAttentionShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const chord = commandChord('next-attention')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  return goToNextAttention()
}

/** Reopen tab (#35): mod+shift+t by default, rebindable in Settings. It
 *  acts exactly where the fixed chord did, on the home page outside
 *  Settings and the palette, and a bare hand-edited chord does not steal
 *  typing. Consumed only when a tab actually reopens. */
function reopenTabShortcut(event: EventPayload): boolean {
  const nav = getNav()
  const notes = notesTabsInView()
  if (!notes && (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen)) return false
  const chord = commandChord('reopen-tab')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  return notes ? reopenNoteTab() : reopenTab()
}

/** Close tab (#35): mod+w by default, rebindable in Settings. It acts
 *  exactly where the fixed chord did, on the home page outside Settings
 *  and the palette, and a bare hand-edited chord does not steal typing.
 *  Consumed only when a tab actually closes. On macOS the shipped chord
 *  arrives as the window close request instead of a key event, and that
 *  path checks this binding too (`shell/CloseGuard.tsx`). */
function closeTabShortcut(event: EventPayload): boolean {
  const nav = getNav()
  const notes = notesTabsInView()
  if (!notes && (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen)) return false
  const chord = commandChord('close-tab')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  return notes ? closeActiveNoteTab() : closeFocusedTab()
}

/** Close pane (#35): mod+shift+w by default, rebindable in Settings. It
 *  acts exactly where the fixed chord did, on the home page outside
 *  Settings and the palette, and a bare hand-edited chord does not steal
 *  typing. Consumed only when a pane actually closes. */
function closePaneShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || nav.paletteOpen) return false
  const chord = commandChord('close-pane')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  return closeFocusedPane()
}

/** Copy link or path (#35): mod+shift+c by default, rebindable in
 *  Settings. It acts exactly where the fixed chord did: the palette and
 *  open dialogs keep their keys, everywhere else the chord is consumed,
 *  with a quiet word when the active surface has no reference. Surface
 *  handlers run first, so a text or terminal selection still wins, and a
 *  bare hand-edited chord does not steal typing. */
function copySurfaceShortcut(event: EventPayload): boolean {
  const nav = getNav()
  if (nav.paletteOpen || kitOverlayOpen()) return false
  const chord = commandChord('copy-surface')
  if (!chord || !chordMatches(chord, event)) return false
  if (!chord.mod && !chord.ctrl && !chord.alt && chord.key.length === 1 && editableHasFocus()) return false
  void copyActiveSurface()
  return true
}

export function onWindowKeyDown(event: EventPayload) {
  // Before every surface handler and the terminal: nothing may shadow the escape from a broken theme.
  if (!event.isHeld && themeResetShortcut(event)) return
  if (terminalOwns(event)) return
  // An auto-repeating switcher chord walks the preview; every other held key is one press.
  if (event.isHeld) { if (switcherActive()) handleSwitcherKeyDown(event); return }
  for (const handler of handlers) if (handler(event)) return
  if (handleSwitcherKeyDown(event)) return
  if (newChatShortcut(event) || searchShortcut(event) || settingsShortcut(event) || panelShortcut(event) || dockShortcut(event) || swarmShortcut(event) || snoozeShortcut(event) || splitShortcut(event) || undoShortcut(event) || markUnreadShortcut(event) || nextAttentionShortcut(event) || reopenTabShortcut(event) || closeTabShortcut(event) || closePaneShortcut(event) || copySurfaceShortcut(event) || toggleReadShortcut(event) || settleShortcut(event) || tabShortcut(event) || regionShortcut(event) || renameShortcut(event)) { setNav({ keyboardNav: true }); return }
  // Mark the change as keyboard-driven before it lands, so nothing it opens animates.
  const before = getNav().keyboardNav
  if (isShortcut(event)) setNav({ keyboardNav: true })
  if (!numberTabShortcut(event) && !shortcut(event) && !historyShortcut(event) && !parentShortcut(event) && !zoomShortcut(event) && !before) setNav({ keyboardNav: false })
}

const isShortcut = (event: EventPayload) => {
  const m = event.modifiers
  for (const id of ['reset-color-theme', 'next-area', 'previous-area', 'rename-thread', 'new-chat', 'open-search', 'open-settings', 'toggle-thread-panel', 'toggle-dock', 'toggle-swarm', 'snooze-thread', 'split-right', 'split-down', 'go-back', 'go-forward', 'undo-sidebar-action', 'mark-thread-unread', 'next-attention', 'reopen-tab', 'close-tab', 'close-pane', 'copy-surface', 'open-parent-thread', 'zoom-in', 'zoom-out', 'actual-size', 'tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5', 'tab-6', 'tab-7', 'tab-8', 'tab-9']) {
    const chord = commandChord(id)
    if (chord && chordMatches(chord, event)) return true
  }
  if (tabCycleDirection(event)) return true
  if (isFocusGroupModifier(m, 'any') && ARROWS.has(event.key ?? '')) return true
  if (zoomKey(event)) return true
  if (isSwitcherChord(event)) return true
  return isPrimaryChord(m, { shift: 'any' }) && !m?.shift
}

/** Window key-up: only the switcher's hold release needs it (`main.tsx` passes this to `render()`). */
export function onWindowKeyUp(event: EventPayload) {
  handleSwitcherKeyUp(event)
}
