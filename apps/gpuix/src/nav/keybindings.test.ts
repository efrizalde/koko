// Bindable commands: chord parsing and matching, built-in collisions, and shipped defaults.
import { expect, test } from 'bun:test'
import { builtinCollision, chordCaps, chordFromEvent, chordMatches, commandChord, chordOwners, conflictingCommand, customChordClaim, droppedBindingIds, COMPOSER_COMMANDS, EFFORT_COMMANDS, evaluateWhen, formatChord, isCustomized, moveBinding, NAV_COMMANDS, SPACE_COMMANDS, TAB_COMMANDS, parseChord, resetAllBindings, resetCommandBinding, sameChord, sanitizeBindings, searchCommands, SELECTION_COMMANDS, THREAD_COMMANDS, TURN_COMMANDS, setCommandBinding, validateChord } from './keybindings.ts'
import { setKeyPlatform } from '../platform/keys.ts'

test('chords parse and format round-trip', () => {
  expect(parseChord('mod+shift+q')).toEqual({ key: 'q', mod: true, ctrl: false, alt: false, shift: true })
  expect(parseChord('alt+q')).toEqual({ key: 'q', mod: false, ctrl: false, alt: true, shift: false })
  expect(parseChord('q')).toEqual({ key: 'q', mod: false, ctrl: false, alt: false, shift: false })
  expect(parseChord('cmd+shift+Q')).toEqual({ key: 'q', mod: true, ctrl: false, alt: false, shift: true })
  expect(formatChord(parseChord('shift+mod+q')!)).toBe('mod+shift+q')
  // The plus key records as a doubled separator and must round-trip,
  // or the saved binding reads back as a typo and never fires.
  expect(parseChord('mod+shift++')).toEqual({ key: '+', mod: true, ctrl: false, alt: false, shift: true })
  expect(parseChord('mod++')).toEqual({ key: '+', mod: true, ctrl: false, alt: false, shift: false })
  expect(formatChord(parseChord('mod+shift++')!)).toBe('mod+shift++')
  expect(sanitizeBindings({ 'zoom-in': 'mod+shift++' })).toEqual({ 'zoom-in': 'mod+shift++' })
  expect(droppedBindingIds({ 'zoom-in': 'mod+shift++' })).toEqual([])
  expect(parseChord('++')).toBeNull()
  expect(parseChord('mod+++')).toBeNull()
  expect(parseChord('')).toBeNull()
  expect(parseChord(null)).toBeNull()
  expect(parseChord('mod+shift')).toBeNull()
  expect(parseChord('hyper+q')).toBeNull()
})

test('matching is exact about modifiers, on both platforms', () => {
  const restore = setKeyPlatform('darwin')
  try {
    const chord = parseChord('mod+shift+q')!
    expect(chordMatches(chord, { key: 'q', modifiers: { cmd: true, shift: true } })).toBe(true)
    expect(chordMatches(chord, { key: 'q', modifiers: { cmd: true } })).toBe(false)
    expect(chordMatches(chord, { key: 'q', modifiers: { cmd: true, shift: true, alt: true } })).toBe(false)
    expect(chordMatches(chord, { key: 'q', modifiers: { ctrl: true, shift: true } })).toBe(false)
    const bare = parseChord('q')!
    expect(chordMatches(bare, { key: 'q', modifiers: {} })).toBe(true)
    expect(chordMatches(bare, { key: 'q', modifiers: { shift: true } })).toBe(false)
  } finally {
    restore()
  }
  const restoreWin = setKeyPlatform('win32')
  try {
    expect(chordMatches(parseChord('mod+q')!, { key: 'q', modifiers: { ctrl: true } })).toBe(true)
    expect(chordMatches(parseChord('mod+q')!, { key: 'q', modifiers: { cmd: true } })).toBe(false)
  } finally {
    restoreWin()
  }
})

test('caps read as macOS glyphs for Kbd to convert', () => {
  expect(chordCaps(parseChord('mod+shift+q')!)).toEqual(['⌘', '⇧', 'Q'])
  expect(chordCaps(parseChord('q')!)).toEqual(['Q'])
  expect(chordCaps(parseChord('shift+f6')!)).toEqual(['⇧', 'F6'])
  expect(chordCaps(parseChord('mod+shift+enter')!)).toEqual(['⌘', '⇧', '↵'])
})

test('built-in collisions are named, free chords are not', () => {
  // Search is bindable now, not a fixed built-in.
  expect(builtinCollision(parseChord('mod+k')!)).toBeNull()
  expect(chordOwners(parseChord('mod+k')!).commands.map((owner) => owner.command.id)).toEqual(['open-search'])
  expect(builtinCollision(parseChord('mod+shift+q')!)).toBeNull()
  expect(builtinCollision(parseChord('q')!)).toBeNull()
})

test('the reference names the window chords the recorder used to miss', () => {
  expect(builtinCollision(parseChord('mod+z')!)).toBeNull()
  expect(chordOwners(parseChord('mod+z')!).commands.map((owner) => owner.command.id)).toEqual(['undo-sidebar-action'])
  // Snooze is bindable now, not a fixed built-in.
  expect(builtinCollision(parseChord('mod+shift+z')!)).toBeNull()
  expect(chordOwners(parseChord('mod+shift+z')!).commands.map((owner) => owner.command.id)).toEqual(['snooze-thread'])
  expect(builtinCollision(parseChord('mod+,')!)).toBeNull()
  expect(chordOwners(parseChord('mod+,')!).commands.map((owner) => owner.command.id)).toEqual(['open-settings'])
  expect(builtinCollision(parseChord('mod+b')!)).toBeNull()
  expect(chordOwners(parseChord('mod+b')!).commands.map((owner) => owner.command.id)).toEqual(['toggle-thread-panel'])
  // Sidebar undo, rename, area cycling, and tab cycling are bindable now, not fixed built-ins.
  expect(builtinCollision(parseChord('f2')!)).toBeNull()
  expect(builtinCollision(parseChord('f6')!)).toBeNull()
  expect(builtinCollision(parseChord('shift+f6')!)).toBeNull()
  expect(chordOwners(parseChord('f6')!).commands.map((owner) => owner.command.id)).toEqual(['next-area'])
  expect(chordOwners(parseChord('shift+f6')!).commands.map((owner) => owner.command.id)).toEqual(['previous-area'])
  expect(chordOwners(parseChord('f2')!).commands.map((owner) => owner.command.id)).toEqual(['rename-thread'])
  // The dock toggle is bindable now, not a fixed built-in.
  expect(builtinCollision(parseChord('mod+n')!)).toBeNull()
  expect(chordOwners(parseChord('mod+n')!).commands.map((owner) => owner.command.id)).toEqual(['new-chat'])
  expect(builtinCollision(parseChord('mod+j')!)).toBeNull()
  expect(chordOwners(parseChord('mod+j')!).commands.map((owner) => owner.command.id)).toEqual(['toggle-dock'])
  // Find in thread is bindable now, not a fixed built-in.
  expect(builtinCollision(parseChord('mod+f')!)).toBeNull()
  expect(chordOwners(parseChord('mod+f')!).commands.map((owner) => owner.command.id)).toEqual(['find-in-thread'])
  // The zoom trio is bindable now, not fixed built-ins.
  expect(builtinCollision(parseChord('mod+=')!)).toBeNull()
  expect(builtinCollision(parseChord('mod+-')!)).toBeNull()
  expect(builtinCollision(parseChord('mod+0')!)).toBeNull()
  expect(chordOwners(parseChord('mod+=')!).commands.map((owner) => owner.command.id)).toEqual(['zoom-in'])
  expect(chordOwners(parseChord('mod+-')!).commands.map((owner) => owner.command.id)).toEqual(['zoom-out'])
  expect(chordOwners(parseChord('mod+0')!).commands.map((owner) => owner.command.id)).toEqual(['actual-size'])
  expect(builtinCollision(parseChord('ctrl+tab')!)).toBeNull()
  expect(builtinCollision(parseChord('ctrl+shift+tab')!)).toBeNull()
  expect(chordOwners(parseChord('ctrl+tab')!).commands.map((owner) => owner.command.id)).toEqual(['next-tab'])
  expect(chordOwners(parseChord('ctrl+shift+tab')!).commands.map((owner) => owner.command.id)).toEqual(['previous-tab'])
  const restore = setKeyPlatform('darwin')
  try {
    expect(builtinCollision(parseChord('mod+tab')!)).toBeNull()
    expect(chordOwners(parseChord('mod+tab')!).commands).toEqual([])
  } finally { restore() }
  const restoreWin = setKeyPlatform('win32')
  try {
    // Control is the primary key there, so the recorded spelling names the same bindable pair.
    expect(builtinCollision(parseChord('mod+tab')!)).toBeNull()
    expect(builtinCollision(parseChord('mod+shift+tab')!)).toBeNull()
    expect(chordOwners(parseChord('mod+tab')!).commands.map((owner) => owner.command.id)).toEqual(['next-tab'])
    expect(chordOwners(parseChord('mod+shift+tab')!).commands.map((owner) => owner.command.id)).toEqual(['previous-tab'])
  } finally { restoreWin() }
})

test('the side chat chord requires Shift and leaves the dock shortcut alone', () => {
  const restore = setKeyPlatform('win32')
  try {
    const side = parseChord(SELECTION_COMMANDS.find(command => command.id === 'start-side-chat-from-selection')?.defaultChord)!
    expect(chordMatches(side, { key: 'j', modifiers: { ctrl: true, shift: true } })).toBe(true)
    expect(chordMatches(side, { key: 'j', modifiers: { ctrl: true } })).toBe(false)
    expect(builtinCollision(side)).toBeNull()
  } finally { restore() }
})

test('quote and save ship unbound and take a binding', () => {
  expect(commandChord('save-selection-to-note')).toBeNull()
  expect(commandChord('cite-selection')).toBeNull()
  setCommandBinding('cite-selection', 'mod+shift+q')
  expect(commandChord('cite-selection')).toEqual({ key: 'q', mod: true, ctrl: false, alt: false, shift: true })
  setCommandBinding('cite-selection', null)
  expect(commandChord('cite-selection')).toBeNull()
})

test('the recent-thread switcher ships on mod+o, clear of tab cycling, and rebinds', () => {
  const restore = setKeyPlatform('darwin')
  try {
    const chord = parseChord(NAV_COMMANDS.find(command => command.id === 'recent-thread-switcher')?.defaultChord)!
    expect(chord).toEqual({ key: 'o', mod: true, ctrl: false, alt: false, shift: false })
    expect(chordMatches(chord, { key: 'o', modifiers: { cmd: true } })).toBe(true)
    // ⌃Tab cycles the open thread's tabs; the switcher never takes it.
    expect(chordMatches(chord, { key: 'tab', modifiers: { ctrl: true } })).toBe(false)
    expect(commandChord('recent-thread-switcher')).toEqual(chord)
    // Settings lists it as a bindable command, not a fixed built-in.
    expect(builtinCollision(chord)).toBeNull()
    expect(searchCommands('recent thread').map((command) => command.id)).toEqual(['recent-thread-switcher'])
    setCommandBinding('recent-thread-switcher', 'alt+o')
    expect(commandChord('recent-thread-switcher')).toEqual({ key: 'o', mod: false, ctrl: false, alt: true, shift: false })
    setCommandBinding('recent-thread-switcher', 'mod+o')
  } finally { restore() }
})

test('recording requires a modifier except for function keys, and warns about layout typing', () => {
  expect(validateChord(parseChord('q')!).ok).toBe(false)
  expect(validateChord(parseChord('q')!).error).toContain('stop')
  expect(validateChord(parseChord('shift+q')!).ok).toBe(false)
  expect(validateChord(parseChord('f5')!)).toEqual({ ok: true })
  expect(validateChord(parseChord('mod+q')!)).toEqual({ ok: true })
  const alt = validateChord(parseChord('alt+q')!)
  expect(alt.ok).toBe(true)
  expect(alt.warning).toContain('layouts')
})

test('a recorded event becomes a chord on both platforms, modifiers alone do not', () => {
  const restore = setKeyPlatform('darwin')
  try {
    expect(chordFromEvent({ key: 'Q', modifiers: { cmd: true, shift: true } })).toEqual({ key: 'q', mod: true, ctrl: false, alt: false, shift: true })
    expect(chordFromEvent({ key: 'shift', modifiers: { shift: true } })).toBeNull()
    // Literal Control records as itself on macOS, distinct from ⌘.
    expect(chordFromEvent({ key: 'q', modifiers: { ctrl: true } })).toEqual({ key: 'q', mod: false, ctrl: true, alt: false, shift: false })
  } finally { restore() }
  const restoreWin = setKeyPlatform('win32')
  try {
    expect(chordFromEvent({ key: 'q', modifiers: { ctrl: true } })).toEqual({ key: 'q', mod: true, ctrl: false, alt: false, shift: false })
  } finally { restoreWin() }
})

test('AltGr text off macOS never matches and never records, plain Ctrl+Alt still does', () => {
  const restoreWin = setKeyPlatform('win32')
  try {
    // German AltGr+Q types `@`: Windows reports it as Ctrl+Alt with the
    // composed character, so it is text, not the mod+alt+q chord.
    const altGr = { key: 'q', keyChar: '@', modifiers: { ctrl: true, alt: true } }
    expect(chordMatches(parseChord('mod+alt+q')!, altGr)).toBe(false)
    expect(chordFromEvent(altGr)).toBeNull()
    // The same modifiers with no composed character are a real chord.
    const plain = { key: 'q', keyChar: 'q', modifiers: { ctrl: true, alt: true } }
    expect(chordMatches(parseChord('mod+alt+q')!, plain)).toBe(true)
    expect(chordFromEvent(plain)).toEqual({ key: 'q', mod: true, ctrl: false, alt: true, shift: false })
    // The Windows key is kept by the shell; recording skips it too.
    expect(chordFromEvent({ key: 'q', modifiers: { cmd: true } })).toBeNull()
  } finally { restoreWin() }
  const restore = setKeyPlatform('darwin')
  try {
    // On macOS ⌃⌥ is a real chord; nothing composes through it.
    const mac = { key: 'q', keyChar: '@', modifiers: { ctrl: true, alt: true } }
    expect(chordMatches(parseChord('ctrl+alt+q')!, mac)).toBe(true)
    expect(chordFromEvent(mac)).toEqual({ key: 'q', mod: false, ctrl: true, alt: true, shift: false })
  } finally { restore() }
})

test('when clauses combine with !, &&, || and parentheses; unknown keys are false', () => {
  const context = { terminalFocused: true, paletteOpen: false, turnRunning: true, platformMac: true }
  expect(evaluateWhen(undefined, context)).toBe(true)
  expect(evaluateWhen('terminalFocused && !paletteOpen', context)).toBe(true)
  expect(evaluateWhen('(paletteOpen || turnRunning) && platformMac', context)).toBe(true)
  expect(evaluateWhen('unknownKey', context)).toBe(false)
  expect(evaluateWhen('terminalFocused &&', context)).toBe(false)
  expect(evaluateWhen('terminalFocused; drop', context)).toBe(false)
})

test('malformed saved bindings are dropped, valid and future ones kept', () => {
  expect(sanitizeBindings(null)).toEqual({})
  expect(sanitizeBindings('nope')).toEqual({})
  expect(sanitizeBindings({
    'cite-selection': 'shift+mod+q',
    'save-selection-to-note': null,
    'start-side-chat-from-selection': 'hyper+q',
    'future-command': 'alt+f9',
    broken: 42,
  })).toEqual({
    'cite-selection': 'mod+shift+q',
    'save-selection-to-note': null,
    'future-command': 'alt+f9',
  })
})

test('dropped saved bindings are named for the warning, valid ones are not', () => {
  expect(droppedBindingIds({})).toEqual([])
  expect(droppedBindingIds({
    'cite-selection': 'mod+shift+q',
    'save-selection-to-note': null,
    'future-command': 'alt+f9',
    'start-side-chat-from-selection': 'hyper+q',
    broken: 42,
    alsoBroken: ['mod+q'],
  })).toEqual(['start-side-chat-from-selection', 'broken', 'alsoBroken'])
  expect(droppedBindingIds('nope')).toEqual(['koko.keybindings'])
  expect(droppedBindingIds(null)).toEqual(['koko.keybindings'])
  expect(droppedBindingIds(['mod+q'])).toEqual(['koko.keybindings'])
})

test('conflicts are named, a replace moves the chord, and reset restores defaults', () => {
  resetAllBindings()
  setCommandBinding('cite-selection', 'mod+shift+q')
  expect(conflictingCommand('save-selection-to-note', parseChord('mod+shift+q')!)?.id).toBe('cite-selection')
  moveBinding('save-selection-to-note', parseChord('mod+shift+q')!)
  expect(commandChord('cite-selection')).toBeNull()
  expect(formatChord(commandChord('save-selection-to-note')!)).toBe('mod+shift+q')
  expect(isCustomized('save-selection-to-note')).toBe(true)
  resetCommandBinding('save-selection-to-note')
  expect(commandChord('save-selection-to-note')).toBeNull()
  expect(isCustomized('save-selection-to-note')).toBe(false)
  setCommandBinding('start-side-chat-from-selection', null)
  expect(commandChord('start-side-chat-from-selection')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('start-side-chat-from-selection')!)).toBe('mod+shift+j')
})

test('search finds unassigned commands, not only bound ones', () => {
  resetAllBindings()
  expect(searchCommands('unassigned').map((command) => command.id)).toEqual(['cite-selection', 'save-selection-to-note', 'show-window', 'previous-turn', 'next-turn', 'toggle-thread-read', 'settle-thread'])
  expect(searchCommands('quote').map((command) => command.id)).toEqual(['cite-selection'])
  expect(searchCommands('mod+shift+j').map((command) => command.id)).toEqual(['start-side-chat-from-selection'])
  expect(searchCommands('settings').map((command) => command.id)).toEqual(['open-settings'])
  expect(searchCommands('dock').map((command) => command.id)).toEqual(['toggle-dock'])
  expect(searchCommands('swarm').map((command) => command.id)).toEqual(['toggle-swarm'])
  expect(searchCommands('snooze').map((command) => command.id)).toEqual(['snooze-thread'])
  expect(searchCommands('new chat').map((command) => command.id)).toEqual(['new-chat'])
  expect(searchCommands('search').map((command) => command.id)).toEqual(['open-search'])
  expect(searchCommands('find').map((command) => command.id)).toEqual(['find-in-thread'])
  expect(searchCommands('theme').map((command) => command.id)).toEqual(['reset-color-theme'])
  expect(searchCommands('')).toHaveLength(62)
})

test('toggle-swarm ships on alt+s, rebinds, and resets', () => {
  resetAllBindings()
  expect(formatChord(commandChord('toggle-swarm')!)).toBe('alt+s')
  setCommandBinding('toggle-swarm', 'alt+b')
  expect(formatChord(commandChord('toggle-swarm')!)).toBe('alt+b')
  resetCommandBinding('toggle-swarm')
  expect(formatChord(commandChord('toggle-swarm')!)).toBe('alt+s')
})

test('search matches modifiers and keys in any order, names and symbols alike', () => {
  resetAllBindings()
  const restore = setKeyPlatform('darwin')
  try {
    setCommandBinding('cite-selection', 'mod+shift+l')
    // The issue example: a reordered query finds Shift+Command+L.
    expect(searchCommands('l+shift+cmd').map((command) => command.id)).toEqual(['cite-selection'])
    expect(searchCommands('shift command l').map((command) => command.id)).toEqual(['cite-selection'])
    expect(searchCommands('⌘⇧L').map((command) => command.id)).toEqual(['cite-selection'])
    // cmd, command and the symbol all find Command shortcuts, and only those.
    for (const query of ['cmd', 'command', '⌘']) {
      const ids = searchCommands(query).map((command) => command.id)
      expect(ids).toContain('cite-selection')
      expect(ids).toContain('recent-thread-switcher')
      expect(ids).not.toContain('lower-reasoning-effort')
    }
    // On macOS ctrl is its own key: it finds the literal-Control pair, not Command chords.
    expect(searchCommands('ctrl').map((command) => command.id)).toEqual(['next-tab', 'previous-tab', 'space-1', 'space-2', 'space-3', 'space-4', 'space-5', 'space-6', 'space-7', 'space-8', 'space-9', 'lower-reasoning-effort', 'raise-reasoning-effort'])
    expect(searchCommands('⌃⇧,').map((command) => command.id)).toEqual(['lower-reasoning-effort'])
    expect(searchCommands('comma').map((command) => command.id)).toEqual(['open-settings', 'lower-reasoning-effort'])
  } finally {
    restore()
    resetAllBindings()
  }
  const restoreWin = setKeyPlatform('win32')
  try {
    // Off macOS the platform label reads Ctrl, so ctrl finds the primary chords too.
    expect(searchCommands('ctrl+o').map((command) => command.id)).toEqual(['recent-thread-switcher'])
    expect(searchCommands('o+control').map((command) => command.id)).toEqual(['recent-thread-switcher'])
    expect(searchCommands('cmd+o').map((command) => command.id)).toEqual(['recent-thread-switcher'])
  } finally {
    restoreWin()
  }
})

test('previous and next turn ship unbound and are searchable in settings', () => {
  expect(TURN_COMMANDS.map(command => command.id)).toEqual(['previous-turn', 'next-turn'])
  for (const command of TURN_COMMANDS) {
    expect(command.defaultChord).toBeNull()
    expect(commandChord(command.id)).toBeNull()
  }
  expect(searchCommands('previous turn').map(command => command.id)).toContain('previous-turn')
  expect(searchCommands('next turn').map(command => command.id)).toContain('next-turn')
})

test('press-to-find names the owner, custom or default, built-in, or nobody', () => {
  resetAllBindings()
  expect(chordOwners(parseChord('mod+o')!)).toEqual({
    commands: [{ command: expect.objectContaining({ id: 'recent-thread-switcher' }), custom: false }],
    builtins: [],
  })
  expect(chordOwners(parseChord('mod+k')!).commands).toEqual([{ command: expect.objectContaining({ id: 'open-search' }), custom: false }])
  expect(chordOwners(parseChord('mod+k')!).builtins).toEqual([])
  expect(chordOwners(parseChord('mod+shift+q')!)).toEqual({ commands: [], builtins: [] })
  setCommandBinding('cite-selection', 'mod+k')
  const shadow = chordOwners(parseChord('mod+k')!)
  // The custom binding shadows the shipped Search default on the same chord.
  expect(shadow.commands).toEqual([
    { command: expect.objectContaining({ id: 'cite-selection' }), custom: true },
    { command: expect.objectContaining({ id: 'open-search' }), custom: false },
  ])
  expect(shadow.builtins).toEqual([])
  resetAllBindings()
})

test('mark thread unread ships on mod+shift+u, listed and rebindable', () => {
  resetAllBindings()
  const mark = THREAD_COMMANDS.find(command => command.id === 'mark-thread-unread')!
  expect(mark.label).toBe('Mark thread unread')
  expect(mark.defaultChord).toBe('mod+shift+u')
  expect(mark.context).toBe('Thread')
  expect(formatChord(commandChord('mark-thread-unread')!)).toBe('mod+shift+u')
  expect(builtinCollision(parseChord('mod+shift+u')!)).toBeNull()
  expect(chordOwners(parseChord('mod+shift+u')!).commands.map((owner) => owner.command.id)).toEqual(['mark-thread-unread'])
  expect(searchCommands('mark unread').map(command => command.id)).toContain('mark-thread-unread')
  expect(searchCommands('mod+shift+u').map(command => command.id)).toEqual(['mark-thread-unread'])
  setCommandBinding('mark-thread-unread', 'alt+u')
  expect(formatChord(commandChord('mark-thread-unread')!)).toBe('alt+u')
  setCommandBinding('mark-thread-unread', null)
  expect(commandChord('mark-thread-unread')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('mark-thread-unread')!)).toBe('mod+shift+u')
})

test('next thread needing attention ships on mod+shift+a, listed and rebindable', () => {
  resetAllBindings()
  const next = NAV_COMMANDS.find(command => command.id === 'next-attention')!
  expect(next.label).toBe('Next thread needing attention')
  expect(next.defaultChord).toBe('mod+shift+a')
  expect(next.context).toBe('Everywhere')
  expect(formatChord(commandChord('next-attention')!)).toBe('mod+shift+a')
  expect(builtinCollision(parseChord('mod+shift+a')!)).toBeNull()
  expect(chordOwners(parseChord('mod+shift+a')!).commands.map((owner) => owner.command.id)).toEqual(['next-attention'])
  expect(searchCommands('attention').map(command => command.id)).toContain('next-attention')
  expect(searchCommands('mod+shift+a').map(command => command.id)).toEqual(['next-attention'])
  setCommandBinding('next-attention', 'alt+a')
  expect(formatChord(commandChord('next-attention')!)).toBe('alt+a')
  setCommandBinding('next-attention', null)
  expect(commandChord('next-attention')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('next-attention')!)).toBe('mod+shift+a')
})

test('reopen tab ships on mod+shift+t, listed and rebindable', () => {
  resetAllBindings()
  const reopen = TAB_COMMANDS.find(command => command.id === 'reopen-tab')!
  expect(reopen.label).toBe('Reopen tab')
  expect(reopen.defaultChord).toBe('mod+shift+t')
  expect(reopen.context).toBe('Thread tabs')
  expect(formatChord(commandChord('reopen-tab')!)).toBe('mod+shift+t')
  expect(builtinCollision(parseChord('mod+shift+t')!)).toBeNull()
  expect(chordOwners(parseChord('mod+shift+t')!).commands.map((owner) => owner.command.id)).toEqual(['reopen-tab'])
  expect(searchCommands('reopen').map(command => command.id)).toContain('reopen-tab')
  expect(searchCommands('mod+shift+t').map(command => command.id)).toEqual(['reopen-tab'])
  setCommandBinding('reopen-tab', 'alt+t')
  expect(formatChord(commandChord('reopen-tab')!)).toBe('alt+t')
  setCommandBinding('reopen-tab', null)
  expect(commandChord('reopen-tab')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('reopen-tab')!)).toBe('mod+shift+t')
})

test('toggle thread read/unread ships unbound beside the thread commands', () => {
  resetAllBindings()
  expect(THREAD_COMMANDS.map(command => command.id)).toEqual(['undo-sidebar-action', 'rename-thread', 'mark-thread-unread', 'snooze-thread', 'toggle-thread-read', 'settle-thread'])
  const toggle = THREAD_COMMANDS.find(command => command.id === 'toggle-thread-read')!
  expect(toggle.defaultChord).toBeNull()
  expect(toggle.context).toBe('Thread')
  expect(commandChord('toggle-thread-read')).toBeNull()
  expect(searchCommands('toggle unread').map(command => command.id)).toContain('toggle-thread-read')
  setCommandBinding('toggle-thread-read', 'mod+shift+r')
  expect(formatChord(commandChord('toggle-thread-read')!)).toBe('mod+shift+r')
  resetAllBindings()
  expect(commandChord('toggle-thread-read')).toBeNull()
})

test('settle or reopen thread ships unbound, so no shipped chord can clash', () => {
  resetAllBindings()
  const settle = THREAD_COMMANDS.find(command => command.id === 'settle-thread')!
  expect(settle.label).toBe('Settle or reopen thread')
  expect(settle.defaultChord).toBeNull()
  expect(settle.context).toBe('Thread')
  expect(commandChord('settle-thread')).toBeNull()
  expect(searchCommands('settle').map(command => command.id)).toContain('settle-thread')
  setCommandBinding('settle-thread', 'mod+shift+d')
  expect(formatChord(commandChord('settle-thread')!)).toBe('mod+shift+d')
  resetAllBindings()
  expect(commandChord('settle-thread')).toBeNull()
})

test('the effort pair ships on literal Control+Shift+comma and period, listed and rebindable', () => {
  resetAllBindings()
  expect(EFFORT_COMMANDS.map(command => [command.id, command.defaultChord, command.context])).toEqual([
    ['lower-reasoning-effort', 'ctrl+shift+,', 'Composer'],
    ['raise-reasoning-effort', 'ctrl+shift+.', 'Composer'],
  ])
  expect(commandChord('lower-reasoning-effort')).toEqual({ key: ',', mod: false, ctrl: true, alt: false, shift: true })
  expect(commandChord('raise-reasoning-effort')).toEqual({ key: '.', mod: false, ctrl: true, alt: false, shift: true })
  expect(chordCaps(commandChord('lower-reasoning-effort')!)).toEqual(['⌃', '⇧', ','])
  expect(searchCommands('reasoning effort').map(command => command.id)).toEqual(['lower-reasoning-effort', 'raise-reasoning-effort'])
  expect(searchCommands('ctrl+shift+,').map(command => command.id)).toEqual(['lower-reasoning-effort'])
  expect(searchCommands('mod+shift+.').map(command => command.id)).toEqual(['raise-reasoning-effort'])
  expect(validateChord(commandChord('lower-reasoning-effort')!)).toEqual({ ok: true })
  setCommandBinding('lower-reasoning-effort', 'mod+shift+,')
  expect(formatChord(commandChord('lower-reasoning-effort')!)).toBe('mod+shift+,')
  setCommandBinding('lower-reasoning-effort', null)
  expect(commandChord('lower-reasoning-effort')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('lower-reasoning-effort')!)).toBe('ctrl+shift+,')
})

test('the effort pair matches Control on every platform, shifted characters included', () => {
  const lower = parseChord('ctrl+shift+,')!
  const raise = parseChord('ctrl+shift+.')!
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    const restore = setKeyPlatform(platform)
    try {
      // Shift turns the comma key into `<` and the period key into `>` on
      // many layouts; both spellings name the key, and the two stay apart.
      expect(chordMatches(lower, { key: '<', modifiers: { ctrl: true, shift: true } })).toBe(true)
      expect(chordMatches(lower, { key: ',', keyChar: '<', modifiers: { ctrl: true, shift: true } })).toBe(true)
      expect(chordMatches(raise, { key: '>', modifiers: { ctrl: true, shift: true } })).toBe(true)
      expect(chordMatches(raise, { key: '.', keyChar: '>', modifiers: { ctrl: true, shift: true } })).toBe(true)
      expect(chordMatches(lower, { key: '>', modifiers: { ctrl: true, shift: true } })).toBe(false)
      expect(chordMatches(raise, { key: '<', modifiers: { ctrl: true, shift: true } })).toBe(false)
      // No Shift, no Alt, and no extra command key.
      expect(chordMatches(lower, { key: ',', modifiers: { ctrl: true } })).toBe(false)
      expect(chordMatches(lower, { key: '<', modifiers: { ctrl: true, shift: true, alt: true } })).toBe(false)
      if (platform === 'darwin') {
        // ⌘⇧, is not the pair: Settings and zoom stay free.
        expect(chordMatches(lower, { key: '<', modifiers: { cmd: true, shift: true } })).toBe(false)
        expect(chordMatches(lower, { key: '<', modifiers: { cmd: true, ctrl: true, shift: true } })).toBe(false)
      } else {
        // The Windows / Super key is not Control.
        expect(chordMatches(lower, { key: '<', modifiers: { cmd: true, ctrl: true, shift: true } })).toBe(false)
      }
    } finally { restore() }
  }
})

test('recording the effort pair round-trips, and press-to-find names it', () => {
  resetAllBindings()
  const restoreMac = setKeyPlatform('darwin')
  try {
    const recorded = chordFromEvent({ key: '<', modifiers: { ctrl: true, shift: true } })!
    expect(formatChord(recorded)).toBe('ctrl+shift+,')
    expect(chordOwners(recorded).commands.map(owner => owner.command.id)).toEqual(['lower-reasoning-effort'])
    // On macOS ⌃K is nobody's; ⌘K is the bindable Search command.
    expect(builtinCollision(parseChord('ctrl+k')!)).toBeNull()
    expect(sameChord(parseChord('ctrl+shift+,')!, parseChord('mod+shift+,')!)).toBe(false)
  } finally { restoreMac() }
  const restoreWin = setKeyPlatform('win32')
  try {
    // Off macOS Control records as the primary; it is still the shipped chord.
    const recorded = chordFromEvent({ key: '>', modifiers: { ctrl: true, shift: true } })!
    expect(formatChord(recorded)).toBe('mod+shift+.')
    expect(chordOwners(recorded).commands.map(owner => owner.command.id)).toEqual(['raise-reasoning-effort'])
    expect(conflictingCommand('cite-selection', recorded)?.id).toBe('raise-reasoning-effort')
    expect(builtinCollision(parseChord('ctrl+k')!)).toBeNull()
    expect(chordOwners(parseChord('ctrl+k')!).commands.map(owner => owner.command.id)).toEqual(['open-search'])
    expect(sameChord(parseChord('ctrl+shift+,')!, parseChord('mod+shift+,')!)).toBe(true)
  } finally { restoreWin() }
})

test('a shipped effort default yields to an explicit binding on the same chord', () => {
  resetAllBindings()
  const restore = setKeyPlatform('win32')
  try {
    const press = { key: '<', modifiers: { ctrl: true, shift: true } }
    // The default alone claims nothing through the explicit-binding check.
    expect(customChordClaim(press, ['lower-reasoning-effort', 'raise-reasoning-effort'])).toBeNull()
    // A binding the person made before the default existed keeps its chord.
    setCommandBinding('cite-selection', 'mod+shift+,')
    expect(customChordClaim(press, ['lower-reasoning-effort', 'raise-reasoning-effort'])?.id).toBe('cite-selection')
    // The effort commands themselves are excepted: their own explicit
    // binding is theirs to run.
    expect(customChordClaim(press, ['cite-selection'])).toBeNull()
  } finally {
    restore()
    resetAllBindings()
  }
})

test('the tab pair ships on Control+Tab and rebinds like the rest', () => {
  resetAllBindings()
  expect(TAB_COMMANDS.map(command => command.id)).toEqual(['next-tab', 'previous-tab', 'reopen-tab', 'close-tab', 'close-pane', 'split-right', 'split-down', 'tab-1', 'tab-2', 'tab-3', 'tab-4', 'tab-5', 'tab-6', 'tab-7', 'tab-8', 'tab-9'])
  expect(formatChord(commandChord('next-tab')!)).toBe('ctrl+tab')
  expect(formatChord(commandChord('previous-tab')!)).toBe('ctrl+shift+tab')
  expect(searchCommands('next tab').map(command => command.id)).toEqual(['next-tab'])
  expect(searchCommands('previous tab').map(command => command.id)).toEqual(['previous-tab'])
  setCommandBinding('next-tab', 'mod+shift+y')
  expect(formatChord(commandChord('next-tab')!)).toBe('mod+shift+y')
  setCommandBinding('next-tab', null)
  expect(commandChord('next-tab')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('next-tab')!)).toBe('ctrl+tab')
})

test('close tab ships on mod+w, listed and rebindable, no longer a built-in', () => {
  resetAllBindings()
  const close = TAB_COMMANDS.find(command => command.id === 'close-tab')!
  expect(close.label).toBe('Close tab')
  expect(close.defaultChord).toBe('mod+w')
  expect(close.context).toBe('Thread tabs')
  expect(formatChord(commandChord('close-tab')!)).toBe('mod+w')
  expect(builtinCollision(parseChord('mod+w')!)).toBeNull()
  expect(chordOwners(parseChord('mod+w')!).commands.map((owner) => owner.command.id)).toEqual(['close-tab'])
  expect(searchCommands('close tab').map(command => command.id)).toContain('close-tab')
  expect(searchCommands('mod+w').map(command => command.id)).toContain('close-tab')
  setCommandBinding('close-tab', 'alt+w')
  expect(formatChord(commandChord('close-tab')!)).toBe('alt+w')
  setCommandBinding('close-tab', null)
  expect(commandChord('close-tab')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('close-tab')!)).toBe('mod+w')
})

test('close pane ships on mod+shift+w, listed and rebindable', () => {
  resetAllBindings()
  const close = TAB_COMMANDS.find(command => command.id === 'close-pane')!
  expect(close.label).toBe('Close pane')
  expect(close.defaultChord).toBe('mod+shift+w')
  expect(close.context).toBe('Thread tabs')
  expect(formatChord(commandChord('close-pane')!)).toBe('mod+shift+w')
  expect(builtinCollision(parseChord('mod+shift+w')!)).toBeNull()
  expect(chordOwners(parseChord('mod+shift+w')!).commands.map((owner) => owner.command.id)).toEqual(['close-pane'])
  expect(searchCommands('close pane').map(command => command.id)).toContain('close-pane')
  expect(searchCommands('mod+shift+w').map(command => command.id)).toEqual(['close-pane'])
  setCommandBinding('close-pane', 'alt+w')
  expect(formatChord(commandChord('close-pane')!)).toBe('alt+w')
  setCommandBinding('close-pane', null)
  expect(commandChord('close-pane')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('close-pane')!)).toBe('mod+shift+w')
})

test('copy link or path ships on mod+shift+c, listed and rebindable', () => {
  resetAllBindings()
  expect(formatChord(commandChord('copy-surface')!)).toBe('mod+shift+c')
  expect(searchCommands('copy link').map(command => command.id)).toEqual(['copy-surface'])
  expect(chordOwners(parseChord('mod+shift+c')!)).toEqual({
    commands: [{ command: expect.objectContaining({ id: 'copy-surface' }), custom: false }],
    builtins: [],
  })
  setCommandBinding('copy-surface', 'mod+shift+y')
  expect(formatChord(commandChord('copy-surface')!)).toBe('mod+shift+y')
  setCommandBinding('copy-surface', null)
  expect(commandChord('copy-surface')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('copy-surface')!)).toBe('mod+shift+c')
})

test('stash draft ships on mod+shift+s, rebinds, and unassigns', () => {
  const chord = parseChord(COMPOSER_COMMANDS.find(command => command.id === 'stash-draft')?.defaultChord)!
  expect(chord).toEqual({ key: 's', mod: true, ctrl: false, alt: false, shift: true })
  expect(commandChord('stash-draft')).toEqual(chord)
  expect(builtinCollision(chord)).toBeNull()
  expect(chordOwners(chord).commands.map((owner) => owner.command.id)).toEqual(['stash-draft'])
  expect(searchCommands('stash').map((command) => command.id)).toEqual(['stash-draft'])
  setCommandBinding('stash-draft', 'mod+shift+d')
  expect(commandChord('stash-draft')?.key).toBe('d')
  setCommandBinding('stash-draft', null)
  expect(commandChord('stash-draft')).toBeNull()
  resetCommandBinding('stash-draft')
  expect(commandChord('stash-draft')).toEqual(chord)
})

test('open parent thread ships per platform and rebinds like the rest', () => {
  resetAllBindings()
  const parent = NAV_COMMANDS.find(command => command.id === 'open-parent-thread')!
  expect(parent.label).toBe('Open parent thread')
  expect(parent.context).toBe('Thread')
  let restore = setKeyPlatform('darwin')
  try {
    expect(formatChord(commandChord('open-parent-thread')!)).toBe('mod+up')
    expect(chordCaps(commandChord('open-parent-thread')!)).toEqual(['⌘', '↑'])
    expect(builtinCollision(parseChord('mod+up')!)).toBeNull()
    expect(chordOwners(parseChord('mod+up')!).commands.map((owner) => owner.command.id)).toEqual(['open-parent-thread'])
    expect(searchCommands('open parent').map(command => command.id)).toEqual(['open-parent-thread'])
    // The queued follow-up commands match the same tokens through their labels.
    expect(searchCommands('mod+up').map(command => command.id)).toEqual(['open-parent-thread', 'edit-newest-queued', 'send-oldest-queued'])
  } finally { restore() }
  restore = setKeyPlatform('linux')
  try {
    expect(formatChord(commandChord('open-parent-thread')!)).toBe('alt+up')
    expect(chordCaps(commandChord('open-parent-thread')!)).toEqual(['⌥', '↑'])
    expect(searchCommands('alt+up').map(command => command.id)).toEqual(['open-parent-thread'])
    setCommandBinding('open-parent-thread', 'mod+shift+y')
    expect(formatChord(commandChord('open-parent-thread')!)).toBe('mod+shift+y')
    setCommandBinding('open-parent-thread', null)
    expect(commandChord('open-parent-thread')).toBeNull()
    resetAllBindings()
    expect(formatChord(commandChord('open-parent-thread')!)).toBe('alt+up')
  } finally { restore(); resetAllBindings() }
})

test('steer or send and advance ships on mod+enter, rebinds, and unassigns', () => {
  const chord = parseChord(COMPOSER_COMMANDS.find(command => command.id === 'steer-or-send-and-advance')?.defaultChord)!
  expect(chord).toEqual({ key: 'enter', mod: true, ctrl: false, alt: false, shift: false })
  expect(commandChord('steer-or-send-and-advance')).toEqual(chord)
  expect(builtinCollision(chord)).toBeNull()
  expect(chordOwners(chord).commands.map((owner) => owner.command.id)).toEqual(['steer-or-send-and-advance'])
  expect(searchCommands('steer or send').map((command) => command.id)).toEqual(['steer-or-send-and-advance'])
  setCommandBinding('steer-or-send-and-advance', 'alt+enter')
  expect(formatChord(commandChord('steer-or-send-and-advance')!)).toBe('alt+enter')
  setCommandBinding('steer-or-send-and-advance', null)
  expect(commandChord('steer-or-send-and-advance')).toBeNull()
  resetCommandBinding('steer-or-send-and-advance')
  expect(commandChord('steer-or-send-and-advance')).toEqual(chord)
})

test('edit newest queued ships on mod+shift+e, rebinds, and unassigns', () => {
  const chord = parseChord(COMPOSER_COMMANDS.find(command => command.id === 'edit-newest-queued')?.defaultChord)!
  expect(chord).toEqual({ key: 'e', mod: true, ctrl: false, alt: false, shift: true })
  expect(commandChord('edit-newest-queued')).toEqual(chord)
  expect(builtinCollision(chord)).toBeNull()
  expect(chordOwners(chord).commands.map((owner) => owner.command.id)).toEqual(['edit-newest-queued'])
  expect(searchCommands('edit newest').map((command) => command.id)).toEqual(['edit-newest-queued'])
  setCommandBinding('edit-newest-queued', 'mod+shift+d')
  expect(commandChord('edit-newest-queued')?.key).toBe('d')
  setCommandBinding('edit-newest-queued', null)
  expect(commandChord('edit-newest-queued')).toBeNull()
  resetCommandBinding('edit-newest-queued')
  expect(commandChord('edit-newest-queued')).toEqual(chord)
})

test('split right and down ship on mod+\\ and mod+shift+\\, listed and rebindable', () => {
  resetAllBindings()
  const right = TAB_COMMANDS.find(command => command.id === 'split-right')!
  const down = TAB_COMMANDS.find(command => command.id === 'split-down')!
  expect([right.label, right.defaultChord, right.context]).toEqual(['Split right', 'mod+\\', 'Thread tabs'])
  expect([down.label, down.defaultChord, down.context]).toEqual(['Split down', 'mod+shift+\\', 'Thread tabs'])
  expect(formatChord(commandChord('split-right')!)).toBe('mod+\\')
  expect(formatChord(commandChord('split-down')!)).toBe('mod+shift+\\')
  expect(builtinCollision(parseChord('mod+\\')!)).toBeNull()
  expect(builtinCollision(parseChord('mod+shift+\\')!)).toBeNull()
  expect(chordOwners(parseChord('mod+\\')!).commands.map((owner) => owner.command.id)).toEqual(['split-right'])
  expect(chordOwners(parseChord('mod+shift+\\')!).commands.map((owner) => owner.command.id)).toEqual(['split-down'])
  expect(searchCommands('split').map(command => command.id)).toEqual(['split-right', 'split-down'])
  expect(searchCommands('mod+\\').map(command => command.id)).toEqual(['split-right', 'split-down'])
  expect(searchCommands('mod+shift+\\').map(command => command.id)).toEqual(['split-down'])
  setCommandBinding('split-right', 'alt+\\')
  expect(formatChord(commandChord('split-right')!)).toBe('alt+\\')
  setCommandBinding('split-down', null)
  expect(commandChord('split-down')).toBeNull()
  resetAllBindings()
  expect(formatChord(commandChord('split-right')!)).toBe('mod+\\')
  expect(formatChord(commandChord('split-down')!)).toBe('mod+shift+\\')
})

test('send oldest queued ships on mod+shift+enter, rebinds, and unassigns', () => {
  const chord = parseChord(COMPOSER_COMMANDS.find(command => command.id === 'send-oldest-queued')?.defaultChord)!
  expect(chord).toEqual({ key: 'enter', mod: true, ctrl: false, alt: false, shift: true })
  expect(commandChord('send-oldest-queued')).toEqual(chord)
  expect(builtinCollision(chord)).toBeNull()
  expect(chordOwners(chord).commands.map((owner) => owner.command.id)).toEqual(['send-oldest-queued'])
  expect(searchCommands('send oldest').map((command) => command.id)).toEqual(['send-oldest-queued'])
  setCommandBinding('send-oldest-queued', 'mod+shift+d')
  expect(commandChord('send-oldest-queued')?.key).toBe('d')
  setCommandBinding('send-oldest-queued', null)
  expect(commandChord('send-oldest-queued')).toBeNull()
  resetCommandBinding('send-oldest-queued')
  expect(commandChord('send-oldest-queued')).toEqual(chord)
})

test('back and forward ship per platform, listed and rebindable', () => {
  resetAllBindings()
  const restoreMac = setKeyPlatform('darwin')
  try {
    expect(formatChord(commandChord('go-back')!)).toBe('mod+[')
    expect(formatChord(commandChord('go-forward')!)).toBe('mod+]')
    expect(chordCaps(commandChord('go-back')!)).toEqual(['⌘', '['])
    expect(chordCaps(commandChord('go-forward')!)).toEqual(['⌘', ']'])
    expect(builtinCollision(parseChord('mod+[')!)).toBeNull()
    expect(builtinCollision(parseChord('mod+]')!)).toBeNull()
    expect(chordOwners(parseChord('mod+[')!).commands.map(owner => owner.command.id)).toEqual(['go-back'])
    expect(chordOwners(parseChord('mod+]')!).commands.map(owner => owner.command.id)).toEqual(['go-forward'])
    expect(searchCommands('go back').map(command => command.id)).toEqual(['go-back'])
    expect(searchCommands('forward').map(command => command.id)).toEqual(['go-forward'])
    expect(searchCommands('cmd+[').map(command => command.id)).toEqual(['go-back'])
    expect(searchCommands('⌘]').map(command => command.id)).toEqual(['go-forward'])
  } finally { restoreMac() }
  const restoreWin = setKeyPlatform('win32')
  try {
    expect(formatChord(commandChord('go-back')!)).toBe('alt+left')
    expect(formatChord(commandChord('go-forward')!)).toBe('alt+right')
    expect(chordCaps(commandChord('go-back')!)).toEqual(['⌥', '←'])
    expect(chordCaps(commandChord('go-forward')!)).toEqual(['⌥', '→'])
    expect(builtinCollision(parseChord('alt+left')!)).toBeNull()
    expect(chordOwners(parseChord('alt+left')!).commands.map(owner => owner.command.id)).toEqual(['go-back'])
    expect(chordOwners(parseChord('alt+right')!).commands.map(owner => owner.command.id)).toEqual(['go-forward'])
    expect(searchCommands('alt+left').map(command => command.id)).toEqual(['go-back'])
    expect(searchCommands('⌥→').map(command => command.id)).toEqual(['go-forward'])
    setCommandBinding('go-back', 'mod+shift+y')
    expect(formatChord(commandChord('go-back')!)).toBe('mod+shift+y')
    setCommandBinding('go-back', null)
    expect(commandChord('go-back')).toBeNull()
    resetAllBindings()
    expect(formatChord(commandChord('go-back')!)).toBe('alt+left')
  } finally {
    restoreWin()
    resetAllBindings()
  }
})

test('space numbers ship per platform, listed and rebindable', () => {
  const restoreMac = setKeyPlatform('darwin')
  try {
    resetAllBindings()
    expect(SPACE_COMMANDS.map(command => command.id)).toEqual(['space-1', 'space-2', 'space-3', 'space-4', 'space-5', 'space-6', 'space-7', 'space-8', 'space-9'])
    for (let n = 1; n <= 9; n++) {
      const command = SPACE_COMMANDS.find(entry => entry.id === `space-${n}`)!
      expect([command.label, command.defaultChord, command.defaultChordOffMac, command.context]).toEqual([`Space ${n}`, `ctrl+${n}`, `alt+${n}`, 'Spaces'])
      expect(formatChord(commandChord(`space-${n}`)!)).toBe(`ctrl+${n}`)
      expect(builtinCollision(parseChord(`ctrl+${n}`)!)).toBeNull()
      expect(chordOwners(parseChord(`ctrl+${n}`)!).commands.map(owner => owner.command.id)).toEqual([`space-${n}`])
    }
    expect(searchCommands('space 3').map(command => command.id)).toEqual(['space-3'])
    setCommandBinding('space-3', 'mod+shift+3')
    expect(formatChord(commandChord('space-3')!)).toBe('mod+shift+3')
    setCommandBinding('space-3', null)
    expect(commandChord('space-3')).toBeNull()
    resetCommandBinding('space-3')
    expect(formatChord(commandChord('space-3')!)).toBe('ctrl+3')
  } finally { restoreMac() }
  const restoreWin = setKeyPlatform('win32')
  try {
    resetAllBindings()
    for (let n = 1; n <= 9; n++) {
      expect(formatChord(commandChord(`space-${n}`)!)).toBe(`alt+${n}`)
      expect(chordOwners(parseChord(`alt+${n}`)!).commands.map(owner => owner.command.id)).toEqual([`space-${n}`])
    }
    expect(searchCommands('alt+3').map(command => command.id)).toEqual(['space-3'])
  } finally {
    restoreWin()
    resetAllBindings()
  }
})

test('tab numbers ship on mod+1 to mod+9, listed and rebindable', () => {
  resetAllBindings()
  for (let n = 1; n <= 9; n++) {
    const command = TAB_COMMANDS.find(entry => entry.id === `tab-${n}`)!
    expect([command.label, command.defaultChord, command.context]).toEqual([`Tab ${n}`, `mod+${n}`, 'Thread tabs'])
    expect(formatChord(commandChord(`tab-${n}`)!)).toBe(`mod+${n}`)
    expect(builtinCollision(parseChord(`mod+${n}`)!)).toBeNull()
    expect(chordOwners(parseChord(`mod+${n}`)!).commands.map(owner => owner.command.id)).toEqual([`tab-${n}`])
  }
  expect(searchCommands('tab 3').map(command => command.id)).toEqual(['tab-3'])
  setCommandBinding('tab-3', 'alt+3')
  expect(formatChord(commandChord('tab-3')!)).toBe('alt+3')
  setCommandBinding('tab-3', null)
  expect(commandChord('tab-3')).toBeNull()
  resetCommandBinding('tab-3')
  expect(formatChord(commandChord('tab-3')!)).toBe('mod+3')
})
