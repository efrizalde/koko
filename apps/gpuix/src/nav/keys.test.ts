import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { EventPayload } from '@gpuix/react'
import { setKeyPlatform } from '../platform/keys.ts'
import { getFocusedPaneId, getState, set, setPane } from '../state.ts'
import { closeTab, getGroup, startSplitView, getSplitRoot, maximizePane } from '../split/store.ts'
import { openTab } from '../tabs/open.ts'
import { noteTerminalFocus, terminalHasFocus } from '../terminal/focus.ts'
import { addWindowKeyHandler, onWindowKeyDown } from './keys.ts'
import { getActiveRegion, noteRegionFocus, registerFocusRegion } from './focusRegions.ts'
import { getNav, setNav } from './store.ts'
import { resetAllBindings, setCommandBinding } from './keybindings.ts'
import { noteEditableFocus } from '../platform/editableFocus.ts'
import { cancelSwitcher, getSwitcherSession, recordThreadUse } from './threadSwitcher.ts'
import { getDock, setDock } from '../dock/store.ts'
import { currentDialogInstance, dialogOpen, showDialog } from '../dialogs/store.ts'
import { getUiZoom, installUiZoom, resetUiZoomForTests, setUiZoom } from '../shell/uiZoom.ts'

const press = (key: string, modifiers: Partial<NonNullable<EventPayload['modifiers']>>) => onWindowKeyDown({ key, modifiers: { cmd: false, ctrl: false, alt: false, shift: false, ...modifiers } } as unknown as EventPayload)

let restore: (() => void) | null = null
beforeEach(() => {
  setNav({ page: 'home', settingsOpen: false, paletteOpen: false, keyboardNav: false })
  set({ sidebarOpen: true })
})
afterEach(() => {
  cancelSwitcher()
  restore?.(); restore = null
  while (terminalHasFocus()) noteTerminalFocus(false)
})

describe('macOS window shortcuts', () => {
  beforeEach(() => { restore = setKeyPlatform('darwin') })
  test('⌘K opens the palette and ⌘B the sidebar; ⌃K does neither', () => {
    press('k', { cmd: true })
    expect(getNav().paletteOpen).toBe(true)
    press('k', { cmd: true })
    press('b', { cmd: true })
    expect(getState().sidebarOpen).toBe(false)
    press('k', { ctrl: true })
    expect(getNav().paletteOpen).toBe(false)
  })
  test('⌘[ goes back (out of Settings); ⌥← does not', () => {
    setNav({ settingsOpen: true })
    press('left', { alt: true })
    expect(getNav().settingsOpen).toBe(true)
    press('[', { cmd: true })
    expect(getNav().settingsOpen).toBe(false)
  })
  test('a focused terminal does not hold back ⌘ shortcuts', () => {
    noteTerminalFocus(true)
    press('k', { cmd: true })
    expect(getNav().paletteOpen).toBe(true)
  })
})

for (const platform of ['win32', 'linux'] as const) describe(`${platform} window shortcuts`, () => {
  beforeEach(() => { restore = setKeyPlatform(platform) })
  test('Ctrl+K opens the palette, Ctrl+B toggles the sidebar, Ctrl+, opens Settings', () => {
    press('k', { ctrl: true })
    expect(getNav().paletteOpen).toBe(true)
    expect(getNav().keyboardNav).toBe(true)
    press('k', { ctrl: true })
    expect(getNav().paletteOpen).toBe(false)
    press('b', { ctrl: true })
    expect(getState().sidebarOpen).toBe(false)
    press(',', { ctrl: true })
    expect(getNav().settingsOpen).toBe(true)
  })
  test('Alt+← goes back (out of Settings); Ctrl+[ does not', () => {
    setNav({ settingsOpen: true })
    press('[', { ctrl: true })
    expect(getNav().settingsOpen).toBe(true)
    press('left', { alt: true })
    expect(getNav().settingsOpen).toBe(false)
  })
  test('the Windows / Super key is not the shortcut key', () => {
    press('k', { cmd: true })
    expect(getNav().paletteOpen).toBe(false)
    press('b', { cmd: true })
    expect(getState().sidebarOpen).toBe(true)
  })
  test('a focused terminal keeps Ctrl+key and Alt+key; Ctrl+Shift shortcuts still reach the app', () => {
    noteTerminalFocus(true)
    const seen: string[] = []
    const off = addWindowKeyHandler(e => { seen.push(e.key ?? ''); return false })
    press('k', { ctrl: true })
    press('b', { ctrl: true })
    press('left', { alt: true })
    expect(getNav().paletteOpen).toBe(false)
    expect(getState().sidebarOpen).toBe(true)
    expect(seen).toEqual([])
    press('n', { ctrl: true, shift: true })
    expect(seen).toEqual(['n'])
    off()
    noteTerminalFocus(false)
    press('k', { ctrl: true })
    expect(getNav().paletteOpen).toBe(true)
  })
})

describe('F6 focus regions', () => {
  test('F6 cycles areas and Shift+F6 reverses; the cycle marks keyboard navigation', () => {
    const focused: string[] = []
    const off = [
      registerFocusRegion('sidebar', { focus: () => (focused.push('sidebar'), true), visible: () => true }),
      registerFocusRegion('composer', { focus: () => (focused.push('composer'), true), visible: () => true }),
    ]
    try {
      noteRegionFocus('sidebar')
      press('f6', {})
      expect(focused).toEqual(['composer'])
      expect(getActiveRegion()).toBe('composer')
      expect(getNav().keyboardNav).toBe(true)
      press('f6', { shift: true })
      expect(getActiveRegion()).toBe('sidebar')
    } finally {
      for (const unregister of off) unregister()
    }
  })

  test('rebinding Next area moves the cycle and unassigning stops it', () => {
    restore = setKeyPlatform('darwin')
    const focused: string[] = []
    const off = [
      registerFocusRegion('sidebar', { focus: () => (focused.push('sidebar'), true), visible: () => true }),
      registerFocusRegion('composer', { focus: () => (focused.push('composer'), true), visible: () => true }),
    ]
    try {
      resetAllBindings()
      setCommandBinding('next-area', 'mod+shift+y')
      noteRegionFocus('sidebar')
      press('f6', {})
      expect(focused).toEqual([])
      press('y', { cmd: true, shift: true })
      expect(focused).toEqual(['composer'])
      // The recorded chord is the explicit terminal override.
      noteTerminalFocus(true)
      press('y', { cmd: true, shift: true })
      expect(focused).toEqual(['composer', 'sidebar'])
      noteTerminalFocus(false)
      setCommandBinding('next-area', null)
      press('y', { cmd: true, shift: true })
      expect(focused).toEqual(['composer', 'sidebar'])
    } finally {
      resetAllBindings()
      for (const unregister of off) unregister()
    }
  })

  test('a focused terminal and an open palette keep F6', () => {
    const off = registerFocusRegion('composer', { focus: () => true, visible: () => true })
    try {
      noteRegionFocus('sidebar')
      noteTerminalFocus(true)
      press('f6', {})
      expect(getActiveRegion()).toBe('sidebar')
      noteTerminalFocus(false)
      setNav({ paletteOpen: true })
      press('f6', {})
      expect(getActiveRegion()).toBe('sidebar')
    } finally {
      off()
      setNav({ paletteOpen: false })
    }
  })
})

describe('recent-thread switcher keys', () => {
  test('Ctrl+O reaches the switcher from a focused terminal; Ctrl+K stays the shell\'s', () => {
    restore = setKeyPlatform('linux')
    const thread = (id: string) => ({ id, status: 'idle', title: id, project_id: 'p', provider: { kind: 'codex' } }) as never
    set({ threads: [thread('keys-a'), thread('keys-b')], selectedId: 'keys-a', selectedMachineId: undefined })
    recordThreadUse({ id: 'keys-b' })
    recordThreadUse({ id: 'keys-a' })
    noteTerminalFocus(true)
    press('k', { ctrl: true })
    expect(getNav().paletteOpen).toBe(false)
    press('o', { ctrl: true })
    expect(getSwitcherSession()?.index).toBe(1)
    press('escape', { ctrl: true })
    expect(getSwitcherSession()).toBeNull()
    expect(getState().selectedId).toBe('keys-a')
    noteTerminalFocus(false)
  })
})

describe('bindable mark thread unread', () => {
  // The mark itself is the daemon's; lifting a dismissal is the local signal
  // that the action ran, so each press starts from a dismissed thread.
  const dismissed = (id: string) => setNav({ automaticUnread: {}, manualUnread: [], attentionDismissals: { [id]: 1 }, unread: {} })
  test('the shipped chord marks, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    set({ threads: [{ id: 'mark-a', title: 'A', status: 'idle', last_seq: 1 } as never], selectedId: 'mark-a' })
    dismissed('mark-a')
    press('u', { cmd: true, shift: true })
    expect(getNav().attentionDismissals['mark-a']).toBeUndefined()
    expect(getNav().keyboardNav).toBe(true)
    dismissed('mark-a')
    setCommandBinding('mark-thread-unread', 'mod+shift+y')
    press('u', { cmd: true, shift: true })
    expect(getNav().attentionDismissals['mark-a']).toBe(1)
    // The palette and Settings keep their keys: the chord does not act under either.
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getNav().attentionDismissals['mark-a']).toBe(1)
    setNav({ paletteOpen: false, settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getNav().attentionDismissals['mark-a']).toBe(1)
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getNav().attentionDismissals['mark-a']).toBeUndefined()
    dismissed('mark-a')
    setCommandBinding('mark-thread-unread', null)
    press('y', { cmd: true, shift: true })
    expect(getNav().attentionDismissals['mark-a']).toBe(1)
    resetAllBindings()
    press('u', { cmd: true, shift: true })
    expect(getNav().attentionDismissals['mark-a']).toBeUndefined()
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('mark-thread-unread', 'u')
    set({ threads: [{ id: 'mark-b', title: 'B', status: 'idle', last_seq: 1 } as never], selectedId: 'mark-b' })
    dismissed('mark-b')
    noteEditableFocus(true)
    try {
      press('u', {})
      expect(getNav().attentionDismissals['mark-b']).toBe(1)
    } finally {
      noteEditableFocus(false)
    }
    press('u', {})
    expect(getNav().attentionDismissals['mark-b']).toBeUndefined()
    resetAllBindings()
  })
  test('off macOS the shipped chord reaches the app from a terminal, and a recorded chord does too', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    set({ threads: [{ id: 'mark-c', title: 'C', status: 'idle', last_seq: 1 } as never], selectedId: 'mark-c' })
    dismissed('mark-c')
    noteTerminalFocus(true)
    try {
      press('u', { ctrl: true, shift: true })
      expect(getNav().attentionDismissals['mark-c']).toBeUndefined()
      dismissed('mark-c')
      setCommandBinding('mark-thread-unread', 'ctrl+u')
      press('u', { ctrl: true })
      expect(getNav().attentionDismissals['mark-c']).toBeUndefined()
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable next thread needing attention', () => {
  const setup = () => set({
    threads: [
      { id: 'attn-here', title: 'Here', status: 'idle', last_seq: 1, updated_at: '2026-12-26T00:00:00Z' },
      { id: 'attn-waiting', title: 'Waiting', status: 'awaiting-approval', last_seq: 1, updated_at: '2026-12-26T00:00:00Z' },
    ] as never,
    selectedId: 'attn-here',
  })
  test('the shipped chord jumps, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setup()
    press('a', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('attn-waiting')
    expect(getNav().keyboardNav).toBe(true)
    setup()
    setCommandBinding('next-attention', 'mod+shift+y')
    press('a', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('attn-here')
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('attn-here')
    setNav({ paletteOpen: false, settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('attn-here')
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('attn-waiting')
    setup()
    setCommandBinding('next-attention', null)
    press('y', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('attn-here')
    resetAllBindings()
    press('a', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('attn-waiting')
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('next-attention', 'a')
    setup()
    noteEditableFocus(true)
    try {
      press('a', {})
      expect(getState().selectedId).toBe('attn-here')
    } finally {
      noteEditableFocus(false)
    }
    press('a', {})
    expect(getState().selectedId).toBe('attn-waiting')
    resetAllBindings()
  })
  test('off macOS the shipped chord reaches the app from a terminal, and a recorded chord does too', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    setup()
    noteTerminalFocus(true)
    try {
      press('a', { ctrl: true, shift: true })
      expect(getState().selectedId).toBe('attn-waiting')
      setup()
      setCommandBinding('next-attention', 'ctrl+a')
      press('a', { ctrl: true })
      expect(getState().selectedId).toBe('attn-waiting')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable reopen tab', () => {
  const setup = () => {
    startSplitView()
    setPane(getFocusedPaneId(), { selectedId: 'reopen-tab-a' })
    openTab('reopen-tab-a', { kind: 'preview' })
    const leaf = getFocusedPaneId()
    closeTab(leaf, 'preview')
    expect(getGroup(leaf).active).toBe('chat')
    return leaf
  }
  test('the shipped chord reopens, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    let leaf = setup()
    press('t', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    expect(getNav().keyboardNav).toBe(true)
    leaf = setup()
    setCommandBinding('reopen-tab', 'mod+shift+y')
    press('t', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('chat')
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('chat')
    setNav({ paletteOpen: false, settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('chat')
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    leaf = setup()
    setCommandBinding('reopen-tab', null)
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('chat')
    resetAllBindings()
    press('t', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('reopen-tab', 't')
    const leaf = setup()
    noteEditableFocus(true)
    try {
      press('t', {})
      expect(getGroup(leaf).active).toBe('chat')
    } finally {
      noteEditableFocus(false)
    }
    press('t', {})
    expect(getGroup(leaf).active).toBe('preview')
    resetAllBindings()
  })
  test('off macOS the shipped chord reaches the app from a terminal, and a recorded chord does too', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    let leaf = setup()
    noteTerminalFocus(true)
    try {
      press('t', { ctrl: true, shift: true })
      expect(getGroup(leaf).active).toBe('preview')
      leaf = setup()
      setCommandBinding('reopen-tab', 'ctrl+t')
      press('t', { ctrl: true })
      expect(getGroup(leaf).active).toBe('preview')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable tab numbers', () => {
  const setup = () => {
    startSplitView()
    setPane(getFocusedPaneId(), { selectedId: 'tab-number-a' })
    openTab('tab-number-a', { kind: 'preview' })
    const leaf = getFocusedPaneId()
    expect(getGroup(leaf).active).toBe('preview')
    return leaf
  }
  test('the shipped chords open by number, a recorded chord moves one, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    const leaf = setup()
    press('1', { cmd: true })
    expect(getGroup(leaf).active).toBe('chat')
    expect(getNav().keyboardNav).toBe(true)
    press('2', { cmd: true })
    expect(getGroup(leaf).active).toBe('preview')
    press('1', { cmd: true })
    press('9', { cmd: true })
    expect(getGroup(leaf).active).toBe('preview')
    setCommandBinding('tab-1', 'mod+shift+y')
    press('1', { cmd: true })
    expect(getGroup(leaf).active).toBe('preview')
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    setNav({ paletteOpen: false, settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('chat')
    press('2', { cmd: true })
    setCommandBinding('tab-1', null)
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    resetAllBindings()
    press('1', { cmd: true })
    expect(getGroup(leaf).active).toBe('chat')
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('tab-1', '1')
    const leaf = setup()
    noteEditableFocus(true)
    try {
      press('1', {})
      expect(getGroup(leaf).active).toBe('preview')
    } finally {
      noteEditableFocus(false)
    }
    press('1', {})
    expect(getGroup(leaf).active).toBe('chat')
    resetAllBindings()
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    const leaf = setup()
    noteTerminalFocus(true)
    try {
      press('1', { ctrl: true })
      expect(getGroup(leaf).active).toBe('preview')
      setCommandBinding('tab-1', 'alt+1')
      press('1', { alt: true })
      expect(getGroup(leaf).active).toBe('chat')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('assignable toggle thread read/unread', () => {
  beforeEach(() => { restore = setKeyPlatform('darwin') })
  test('unbound by default; a bound chord flips the open thread marker', () => {
    resetAllBindings()
    set({ threads: [{ id: 'toggle-a', title: 'A', status: 'idle', last_seq: 1 } as never], selectedId: 'toggle-a' })
    setNav({ automaticUnread: { 'toggle-a': true }, manualUnread: [], attentionDismissals: {} })
    press('r', { cmd: true, shift: true })
    expect(getNav().unread['toggle-a']).toBe(true)
    setCommandBinding('toggle-thread-read', 'mod+shift+r')
    press('r', { cmd: true, shift: true })
    expect(getNav().unread['toggle-a']).toBeUndefined()
    expect(getNav().keyboardNav).toBe(true)
    // The palette keeps its keys: the chord does not act under it.
    setNav({ automaticUnread: { 'toggle-a': true }, paletteOpen: true })
    press('r', { cmd: true, shift: true })
    expect(getNav().unread['toggle-a']).toBe(true)
    resetAllBindings()
  })
})

describe('assignable settle or reopen thread', () => {
  beforeEach(() => { restore = setKeyPlatform('darwin') })
  test('unbound by default; a bound chord reopens a settled open thread', () => {
    resetAllBindings()
    set({ threads: [{ id: 'settle-a', title: 'A', status: 'idle', last_seq: 1, project_id: 'p' } as never], selectedId: 'settle-a' })
    setNav({ settled: { 'settle-a': { seq: 1, at: 1 } } })
    press('d', { cmd: true, shift: true })
    expect(getNav().settled['settle-a']).toBeDefined()
    setCommandBinding('settle-thread', 'mod+shift+d')
    press('d', { cmd: true, shift: true })
    expect(getNav().settled['settle-a']).toBeUndefined()
    expect(getNav().keyboardNav).toBe(true)
    // The palette keeps its keys: the chord does not act under it.
    setNav({ settled: { 'settle-a': { seq: 1, at: 1 } }, paletteOpen: true })
    press('d', { cmd: true, shift: true })
    expect(getNav().settled['settle-a']).toBeDefined()
    resetAllBindings()
  })
  test('a running thread cannot settle, so the chord is not consumed', () => {
    resetAllBindings()
    setCommandBinding('settle-thread', 'mod+shift+d')
    set({ threads: [{ id: 'settle-b', title: 'B', status: 'running', last_seq: 1, project_id: 'p' } as never], selectedId: 'settle-b' })
    setNav({ settled: {}, keyboardNav: false })
    press('d', { cmd: true, shift: true })
    expect(getNav().settled['settle-b']).toBeUndefined()
    expect(getNav().keyboardNav).toBe(false)
    resetAllBindings()
  })
})

describe('bindable Search shortcut', () => {
  test('the shipped chord toggles the palette, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setNav({ paletteOpen: false })
    press('k', { cmd: true })
    expect(getNav().paletteOpen).toBe(true)
    press('k', { cmd: true })
    expect(getNav().paletteOpen).toBe(false)
    setCommandBinding('open-search', 'alt+k')
    press('k', { cmd: true })
    expect(getNav().paletteOpen).toBe(false)
    press('k', { alt: true })
    expect(getNav().paletteOpen).toBe(true)
    expect(getNav().keyboardNav).toBe(true)
    setCommandBinding('open-search', null)
    press('k', { alt: true })
    expect(getNav().paletteOpen).toBe(true)
    setNav({ paletteOpen: false })
    resetAllBindings()
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    setNav({ paletteOpen: false })
    noteTerminalFocus(true)
    try {
      press('k', { ctrl: true })
      expect(getNav().paletteOpen).toBe(false)
      setCommandBinding('open-search', 'alt+k')
      press('k', { alt: true })
      expect(getNav().paletteOpen).toBe(true)
    } finally {
      noteTerminalFocus(false)
      setNav({ paletteOpen: false })
      resetAllBindings()
    }
  })
})

describe('bindable Snooze shortcut', () => {
  test('the shipped chord opens snooze for the open thread, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    set({ selectedId: 'snooze-a' })
    press('z', { cmd: true, shift: true })
    expect(dialogOpen()).toBe(true)
    expect(getNav().keyboardNav).toBe(true)
    showDialog(null)
    // The palette keeps its keys: the chord does not act under it.
    setNav({ paletteOpen: true })
    press('z', { cmd: true, shift: true })
    expect(dialogOpen()).toBe(false)
    setNav({ paletteOpen: false })
    setCommandBinding('snooze-thread', 'alt+z')
    press('z', { cmd: true, shift: true })
    expect(dialogOpen()).toBe(false)
    press('z', { alt: true })
    expect(dialogOpen()).toBe(true)
    showDialog(null)
    setCommandBinding('snooze-thread', null)
    press('z', { alt: true })
    expect(dialogOpen()).toBe(false)
    resetAllBindings()
  })
  test('off macOS the shipped chord reaches the app from a terminal, and a recorded Alt chord does too', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    set({ selectedId: 'snooze-a' })
    noteTerminalFocus(true)
    try {
      // Ctrl+Shift is the window's in a terminal there, as before.
      press('z', { ctrl: true, shift: true })
      expect(dialogOpen()).toBe(true)
      showDialog(null)
      const before = currentDialogInstance()
      setCommandBinding('snooze-thread', 'alt+z')
      press('z', { alt: true })
      expect(dialogOpen()).toBe(true)
      expect(currentDialogInstance()).toBeGreaterThan(before)
      showDialog(null)
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable Settings shortcut', () => {
  test('the shipped chord opens, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    press(',', { cmd: true })
    expect(getNav().settingsOpen).toBe(true)
    setNav({ settingsOpen: false, paletteOpen: true })
    setCommandBinding('open-settings', 'alt+,')
    press(',', { cmd: true })
    expect(getNav().settingsOpen).toBe(false)
    press(',', { alt: true })
    expect(getNav().settingsOpen).toBe(true)
    expect(getNav().paletteOpen).toBe(false)
    expect(getNav().keyboardNav).toBe(true)
    setNav({ settingsOpen: false })
    setCommandBinding('open-settings', null)
    press(',', { alt: true })
    expect(getNav().settingsOpen).toBe(false)
    resetAllBindings()
    press(',', { cmd: true })
    expect(getNav().settingsOpen).toBe(true)
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    noteTerminalFocus(true)
    try {
      press(',', { ctrl: true })
      expect(getNav().settingsOpen).toBe(false)
      setCommandBinding('open-settings', 'ctrl+shift+,')
      press(',', { ctrl: true, shift: true })
      expect(getNav().settingsOpen).toBe(true)
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable New chat shortcut', () => {
  test('the shipped chord opens a chat, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setNav({ page: 'notes', settingsOpen: true, paletteOpen: true })
    press('n', { cmd: true })
    expect(getNav().page).toBe('home')
    expect(getNav().settingsOpen).toBe(false)
    expect(getNav().paletteOpen).toBe(false)
    expect(getNav().keyboardNav).toBe(true)
    setCommandBinding('new-chat', 'alt+n')
    setNav({ page: 'notes' })
    press('n', { cmd: true })
    expect(getNav().page).toBe('notes')
    press('n', { alt: true })
    expect(getNav().page).toBe('home')
    setCommandBinding('new-chat', null)
    setNav({ page: 'notes' })
    press('n', { alt: true })
    expect(getNav().page).toBe('notes')
    resetAllBindings()
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    setNav({ page: 'notes' })
    noteTerminalFocus(true)
    try {
      press('n', { ctrl: true })
      expect(getNav().page).toBe('notes')
      setCommandBinding('new-chat', 'ctrl+shift+n')
      press('n', { ctrl: true, shift: true })
      expect(getNav().page).toBe('home')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('rebindable tab cycling', () => {
  test('the shipped pair cycles, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    startSplitView()
    setPane(getFocusedPaneId(), { selectedId: 'tab-cycle-a' })
    openTab('tab-cycle-a', { kind: 'preview' })
    const leaf = getFocusedPaneId()
    try {
      expect(getGroup(leaf).active).toBe('preview')
      press('tab', { ctrl: true })
      expect(getGroup(leaf).active).toBe('chat')
      press('tab', { ctrl: true, shift: true })
      expect(getGroup(leaf).active).toBe('preview')
      setCommandBinding('next-tab', 'mod+shift+y')
      press('tab', { ctrl: true })
      expect(getGroup(leaf).active).toBe('preview')
      press('y', { cmd: true, shift: true })
      expect(getGroup(leaf).active).toBe('chat')
      // The palette keeps its keys: the recorded chord does not act under it.
      setNav({ paletteOpen: true })
      press('y', { cmd: true, shift: true })
      expect(getGroup(leaf).active).toBe('chat')
      setNav({ paletteOpen: false })
      setCommandBinding('next-tab', null)
      press('y', { cmd: true, shift: true })
      expect(getGroup(leaf).active).toBe('chat')
    } finally {
      resetAllBindings()
      setNav({ paletteOpen: false })
    }
  })
})

describe('bindable close tab', () => {
  const setup = () => {
    startSplitView()
    setPane(getFocusedPaneId(), { selectedId: 'close-tab-a' })
    openTab('close-tab-a', { kind: 'preview' })
    const leaf = getFocusedPaneId()
    expect(getGroup(leaf).active).toBe('preview')
    return leaf
  }
  test('the shipped chord closes, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    let leaf = setup()
    press('w', { cmd: true })
    expect(getGroup(leaf).active).toBe('chat')
    expect(getNav().keyboardNav).toBe(true)
    leaf = setup()
    setCommandBinding('close-tab', 'mod+shift+y')
    press('w', { cmd: true })
    expect(getGroup(leaf).active).toBe('preview')
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    setNav({ paletteOpen: false, settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('chat')
    leaf = setup()
    setCommandBinding('close-tab', null)
    press('y', { cmd: true, shift: true })
    expect(getGroup(leaf).active).toBe('preview')
    press('w', { cmd: true })
    expect(getGroup(leaf).active).toBe('preview')
    resetAllBindings()
    press('w', { cmd: true })
    expect(getGroup(leaf).active).toBe('chat')
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('close-tab', 'w')
    const leaf = setup()
    noteEditableFocus(true)
    try {
      press('w', {})
      expect(getGroup(leaf).active).toBe('preview')
    } finally {
      noteEditableFocus(false)
    }
    press('w', {})
    expect(getGroup(leaf).active).toBe('chat')
    resetAllBindings()
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    const leaf = setup()
    noteTerminalFocus(true)
    try {
      press('w', { ctrl: true })
      expect(getGroup(leaf).active).toBe('preview')
      setCommandBinding('close-tab', 'ctrl+shift+w')
      press('w', { ctrl: true, shift: true })
      expect(getGroup(leaf).active).toBe('chat')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable close pane', () => {
  const split = () => {
    startSplitView()
    if (getSplitRoot().kind === 'leaf') press('\\', { cmd: true })
    expect(getSplitRoot().kind).not.toBe('leaf')
  }
  test('the shipped chord closes, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    split()
    press('w', { cmd: true, shift: true })
    expect(getSplitRoot().kind).toBe('leaf')
    expect(getNav().keyboardNav).toBe(true)
    split()
    setCommandBinding('close-pane', 'mod+shift+y')
    press('w', { cmd: true, shift: true })
    expect(getSplitRoot().kind).not.toBe('leaf')
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getSplitRoot().kind).not.toBe('leaf')
    setNav({ paletteOpen: false, settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getSplitRoot().kind).not.toBe('leaf')
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getSplitRoot().kind).toBe('leaf')
    split()
    setCommandBinding('close-pane', null)
    press('y', { cmd: true, shift: true })
    expect(getSplitRoot().kind).not.toBe('leaf')
    resetAllBindings()
    press('w', { cmd: true, shift: true })
    expect(getSplitRoot().kind).toBe('leaf')
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('close-pane', 'w')
    split()
    noteEditableFocus(true)
    try {
      press('w', {})
      expect(getSplitRoot().kind).not.toBe('leaf')
    } finally {
      noteEditableFocus(false)
    }
    press('w', {})
    expect(getSplitRoot().kind).toBe('leaf')
    resetAllBindings()
  })
  test('off macOS the shipped chord reaches the app from a terminal, and a recorded chord does too', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    startSplitView()
    if (getSplitRoot().kind === 'leaf') press('\\', { ctrl: true })
    expect(getSplitRoot().kind).not.toBe('leaf')
    noteTerminalFocus(true)
    try {
      press('w', { ctrl: true, shift: true })
      expect(getSplitRoot().kind).toBe('leaf')
      noteTerminalFocus(false)
      press('\\', { ctrl: true })
      expect(getSplitRoot().kind).not.toBe('leaf')
      setCommandBinding('close-pane', 'ctrl+w')
      noteTerminalFocus(true)
      press('w', { ctrl: true })
      expect(getSplitRoot().kind).toBe('leaf')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable split right and down', () => {
  const resetSplit = () => {
    startSplitView()
    maximizePane(getFocusedPaneId())
    expect(getSplitRoot().kind).toBe('leaf')
  }
  const direction = () => { const root = getSplitRoot(); return root.kind === 'split' ? root.direction : null }
  test('the shipped pair splits, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    resetSplit()
    press('\\', { cmd: true })
    expect(direction()).toBe('horizontal')
    expect(getNav().keyboardNav).toBe(true)
    resetSplit()
    press('\\', { cmd: true, shift: true })
    expect(direction()).toBe('vertical')
    resetSplit()
    setCommandBinding('split-right', 'mod+shift+y')
    press('\\', { cmd: true })
    expect(direction()).toBeNull()
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(direction()).toBeNull()
    setNav({ paletteOpen: false, settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(direction()).toBeNull()
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(direction()).toBe('horizontal')
    resetSplit()
    setCommandBinding('split-down', null)
    press('\\', { cmd: true, shift: true })
    expect(direction()).toBeNull()
    resetAllBindings()
    press('\\', { cmd: true, shift: true })
    expect(direction()).toBe('vertical')
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('split-right', 'y')
    resetSplit()
    noteEditableFocus(true)
    try {
      press('y', {})
      expect(direction()).toBeNull()
    } finally {
      noteEditableFocus(false)
    }
    press('y', {})
    expect(direction()).toBe('horizontal')
    resetAllBindings()
  })
  test('off macOS a terminal keeps shipped Ctrl+\\, shipped Ctrl+Shift+\\ reaches the app, and a recorded chord does too', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    resetSplit()
    noteTerminalFocus(true)
    try {
      press('\\', { ctrl: true })
      expect(direction()).toBeNull()
      press('\\', { ctrl: true, shift: true })
      expect(direction()).toBe('vertical')
      resetSplit()
      setCommandBinding('split-right', 'ctrl+\\')
      press('\\', { ctrl: true })
      expect(direction()).toBe('horizontal')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable thread panel toggle', () => {
  test('the shipped chord toggles, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    set({ sidebarOpen: true })
    press('b', { cmd: true })
    expect(getState().sidebarOpen).toBe(false)
    setCommandBinding('toggle-thread-panel', 'mod+shift+y')
    press('b', { cmd: true })
    expect(getState().sidebarOpen).toBe(false)
    press('y', { cmd: true, shift: true })
    expect(getState().sidebarOpen).toBe(true)
    expect(getNav().keyboardNav).toBe(true)
    // Notes keep their layout, exactly where the fixed chord stood down.
    setNav({ page: 'notes' })
    press('y', { cmd: true, shift: true })
    expect(getState().sidebarOpen).toBe(true)
    setNav({ page: 'home' })
    setCommandBinding('toggle-thread-panel', null)
    press('y', { cmd: true, shift: true })
    expect(getState().sidebarOpen).toBe(true)
    resetAllBindings()
    press('b', { cmd: true })
    expect(getState().sidebarOpen).toBe(false)
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    set({ sidebarOpen: true })
    noteTerminalFocus(true)
    try {
      press('b', { ctrl: true })
      expect(getState().sidebarOpen).toBe(true)
      setCommandBinding('toggle-thread-panel', 'ctrl+shift+y')
      press('y', { ctrl: true, shift: true })
      expect(getState().sidebarOpen).toBe(false)
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable dock toggle', () => {
  test('the shipped chord toggles, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    set({ selectedId: null })
    setDock(null, { open: false })
    press('j', { cmd: true })
    expect(getDock(null).open).toBe(true)
    setCommandBinding('toggle-dock', 'mod+shift+y')
    press('j', { cmd: true })
    expect(getDock(null).open).toBe(true)
    press('y', { cmd: true, shift: true })
    expect(getDock(null).open).toBe(false)
    // Settings keeps its keys: the recorded chord does not act there.
    setNav({ settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getDock(null).open).toBe(false)
    setNav({ settingsOpen: false })
    setCommandBinding('toggle-dock', null)
    press('y', { cmd: true, shift: true })
    expect(getDock(null).open).toBe(false)
    resetAllBindings()
    press('j', { cmd: true })
    expect(getDock(null).open).toBe(true)
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    set({ selectedId: null })
    setDock(null, { open: false })
    noteTerminalFocus(true)
    try {
      press('j', { ctrl: true })
      expect(getDock(null).open).toBe(false)
      setCommandBinding('toggle-dock', 'ctrl+shift+y')
      press('y', { ctrl: true, shift: true })
      expect(getDock(null).open).toBe(true)
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable sidebar undo', () => {
  test('the shipped chord undoes, a recorded chord moves it, unassign stops it', async () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    const { undoToast, pendingUndos } = await import('./undo.ts')
    const undone: string[] = []
    undoToast('Pinned', () => undone.push('pin'))
    press('z', { cmd: true })
    expect(undone).toEqual(['pin'])
    setCommandBinding('undo-sidebar-action', 'mod+shift+y')
    undoToast('Archived', () => undone.push('archive'))
    press('z', { cmd: true })
    expect(undone).toEqual(['pin'])
    press('y', { cmd: true, shift: true })
    expect(undone).toEqual(['pin', 'archive'])
    // The palette keeps its keys: the recorded chord does not act under it.
    undoToast('Snoozed', () => undone.push('snooze'))
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(undone).toEqual(['pin', 'archive'])
    setNav({ paletteOpen: false })
    setCommandBinding('undo-sidebar-action', null)
    press('y', { cmd: true, shift: true })
    expect(undone).toEqual(['pin', 'archive'])
    expect(pendingUndos()).toBe(1)
    resetAllBindings()
    press('z', { cmd: true })
    expect(undone).toEqual(['pin', 'archive', 'snooze'])
  })
  test('off macOS a focused terminal keeps the shipped chord; a recorded chord reaches the app', async () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    const { undoToast } = await import('./undo.ts')
    const undone: string[] = []
    undoToast('Pinned', () => undone.push('pin'))
    noteTerminalFocus(true)
    try {
      press('z', { ctrl: true })
      expect(undone).toEqual([])
      setCommandBinding('undo-sidebar-action', 'ctrl+shift+y')
      press('y', { ctrl: true, shift: true })
      expect(undone).toEqual(['pin'])
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable copy link or path', () => {
  test('the shipped chord is consumed, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setNav({ keyboardNav: false })
    press('c', { cmd: true, shift: true })
    expect(getNav().keyboardNav).toBe(true)
    setCommandBinding('copy-surface', 'mod+shift+y')
    setNav({ keyboardNav: false })
    press('c', { cmd: true, shift: true })
    expect(getNav().keyboardNav).toBe(false)
    press('y', { cmd: true, shift: true })
    expect(getNav().keyboardNav).toBe(true)
    // The palette keeps its keys: the recorded chord does not act under it.
    setNav({ paletteOpen: true, keyboardNav: false })
    press('y', { cmd: true, shift: true })
    expect(getNav().keyboardNav).toBe(false)
    setNav({ paletteOpen: false })
    setCommandBinding('copy-surface', null)
    press('y', { cmd: true, shift: true })
    expect(getNav().keyboardNav).toBe(false)
    resetAllBindings()
  })
  test('off macOS the shipped chord reaches the app from a terminal; a recorded chord is the override', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    noteTerminalFocus(true)
    try {
      setNav({ keyboardNav: false })
      press('c', { ctrl: true, shift: true })
      expect(getNav().keyboardNav).toBe(true)
      setCommandBinding('copy-surface', 'ctrl+y')
      setNav({ keyboardNav: false })
      press('c', { ctrl: true, shift: true })
      expect(getNav().keyboardNav).toBe(false)
      press('y', { ctrl: true })
      expect(getNav().keyboardNav).toBe(true)
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable open parent thread', () => {
  const child = (id: string) => ({ id, title: id, status: 'idle', last_seq: 1, parent_thread_id: 'parent-a', subagent: { status: 'completed' } }) as never
  const parent = { id: 'parent-a', title: 'Parent', status: 'idle', last_seq: 1 } as never
  const openChild = () => set({ threads: [parent, child('child-a')], selectedId: 'child-a' })
  test('the shipped chord opens, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    openChild()
    press('up', { cmd: true })
    expect(getState().selectedId).toBe('parent-a')
    expect(getNav().keyboardNav).toBe(true)
    openChild()
    setCommandBinding('open-parent-thread', 'mod+shift+y')
    press('up', { cmd: true })
    expect(getState().selectedId).toBe('child-a')
    setNav({ settingsOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('child-a')
    setNav({ settingsOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('parent-a')
    openChild()
    setCommandBinding('open-parent-thread', null)
    press('y', { cmd: true, shift: true })
    expect(getState().selectedId).toBe('child-a')
    resetAllBindings()
    press('up', { cmd: true })
    expect(getState().selectedId).toBe('parent-a')
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('open-parent-thread', 'y')
    openChild()
    noteEditableFocus(true)
    try {
      press('y', {})
      expect(getState().selectedId).toBe('child-a')
    } finally {
      noteEditableFocus(false)
    }
    press('y', {})
    expect(getState().selectedId).toBe('parent-a')
    resetAllBindings()
  })
  test('off macOS Alt+Up ships, a terminal keeps it, and a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    openChild()
    press('up', { alt: true })
    expect(getState().selectedId).toBe('parent-a')
    openChild()
    noteTerminalFocus(true)
    try {
      press('up', { alt: true })
      expect(getState().selectedId).toBe('child-a')
      setCommandBinding('open-parent-thread', 'ctrl+shift+y')
      press('y', { ctrl: true, shift: true })
      expect(getState().selectedId).toBe('parent-a')
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
})

describe('bindable back and forward', () => {
  test('the shipped pair acts, recorded chords move it, unassign stops it, reset restores it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setNav({ settingsOpen: true, paletteOpen: false, keyboardNav: false })
    press('[', { cmd: true })
    expect(getNav().settingsOpen).toBe(false)
    expect(getNav().keyboardNav).toBe(true)
    // Forward stands down in Settings, exactly where the fixed chord did.
    setNav({ settingsOpen: true, keyboardNav: false })
    press(']', { cmd: true })
    expect(getNav().settingsOpen).toBe(true)
    setCommandBinding('go-back', 'mod+shift+y')
    press('[', { cmd: true })
    expect(getNav().settingsOpen).toBe(true)
    // The palette keeps its keys.
    setNav({ paletteOpen: true })
    press('y', { cmd: true, shift: true })
    expect(getNav().settingsOpen).toBe(true)
    setNav({ paletteOpen: false })
    press('y', { cmd: true, shift: true })
    expect(getNav().settingsOpen).toBe(false)
    setNav({ settingsOpen: true })
    setCommandBinding('go-back', null)
    press('y', { cmd: true, shift: true })
    expect(getNav().settingsOpen).toBe(true)
    resetAllBindings()
    press('[', { cmd: true })
    expect(getNav().settingsOpen).toBe(false)
  })
  test('off macOS a focused terminal keeps the shipped Alt arrows; a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    setNav({ settingsOpen: true, paletteOpen: false })
    noteTerminalFocus(true)
    try {
      press('left', { alt: true })
      expect(getNav().settingsOpen).toBe(true)
      setCommandBinding('go-back', 'ctrl+shift+y')
      press('y', { ctrl: true, shift: true })
      expect(getNav().settingsOpen).toBe(false)
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
    }
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setCommandBinding('go-back', 'y')
    setNav({ settingsOpen: true, paletteOpen: false })
    noteEditableFocus(true)
    try {
      press('y', {})
      expect(getNav().settingsOpen).toBe(true)
    } finally {
      noteEditableFocus(false)
      resetAllBindings()
    }
    press('[', { cmd: true })
    expect(getNav().settingsOpen).toBe(false)
  })
})

describe('bindable zoom trio', () => {
  const installZoom = () => {
    resetUiZoomForTests()
    let zoom = 1
    const report = () => ({ zoom, scale: 2, displayWidth: 4000, displayHeight: 3000 })
    installUiZoom({ getUiZoom: report, setUiZoom: (next: number) => { zoom = next; return report() }, setMenuCommandCallback: () => {} })
    setUiZoom(1)
  }
  test('the shipped trio zooms, the plus alias stands, a recorded chord moves it, unassign stops it', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    installZoom()
    press('=', { cmd: true })
    expect(getUiZoom()).toBe(1.1)
    expect(getNav().keyboardNav).toBe(true)
    press('+', { cmd: true, shift: true })
    expect(getUiZoom()).toBe(1.25)
    press('-', { cmd: true })
    expect(getUiZoom()).toBe(1.1)
    press('0', { cmd: true })
    expect(getUiZoom()).toBe(1)
    setCommandBinding('zoom-in', 'mod+shift+y')
    press('=', { cmd: true })
    expect(getUiZoom()).toBe(1)
    press('+', { cmd: true, shift: true })
    expect(getUiZoom()).toBe(1)
    press('y', { cmd: true, shift: true })
    expect(getUiZoom()).toBe(1.1)
    setCommandBinding('zoom-out', null)
    press('-', { cmd: true })
    expect(getUiZoom()).toBe(1.1)
    resetAllBindings()
    press('-', { cmd: true })
    expect(getUiZoom()).toBe(1)
    resetUiZoomForTests()
  })
  test('a bare hand-edited chord does not steal typing', () => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    installZoom()
    setCommandBinding('zoom-in', 'y')
    noteEditableFocus(true)
    try {
      press('y', {})
      expect(getUiZoom()).toBe(1)
    } finally {
      noteEditableFocus(false)
    }
    press('y', {})
    expect(getUiZoom()).toBe(1.1)
    resetAllBindings()
    resetUiZoomForTests()
  })
  test('off macOS the shipped chord reaches the app from a terminal, a freed chord stays with the shell, a recorded chord reaches the app', () => {
    restore = setKeyPlatform('linux')
    resetAllBindings()
    installZoom()
    noteTerminalFocus(true)
    try {
      press('=', { ctrl: true })
      expect(getUiZoom()).toBe(1.1)
      setCommandBinding('zoom-in', null)
      press('=', { ctrl: true })
      expect(getUiZoom()).toBe(1.1)
      setCommandBinding('zoom-in', 'ctrl+shift+y')
      press('y', { ctrl: true, shift: true })
      expect(getUiZoom()).toBe(1.25)
    } finally {
      noteTerminalFocus(false)
      resetAllBindings()
      resetUiZoomForTests()
    }
  })
})
