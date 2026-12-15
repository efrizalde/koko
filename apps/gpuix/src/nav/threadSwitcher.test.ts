import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { EventPayload } from '@gpuix/react'
import { setKeyPlatform } from '../platform/keys.ts'
import { getState, set, type StateThread } from '../state.ts'
import { setCommandBinding } from './keybindings.ts'
import { setNav } from './store.ts'
import { cancelSwitcher, getSwitcherSession, handleSwitcherKeyDown, handleSwitcherKeyUp, recordThreadUse, SWITCHER_COMMAND } from './threadSwitcher.ts'

const thread = (id: string, status: StateThread['status'] = 'idle') =>
  ({ id, status, title: id, project_id: 'p', provider: { kind: 'codex' } }) as unknown as StateThread
const press = (key: string, modifiers: Partial<NonNullable<EventPayload['modifiers']>> = {}) =>
  handleSwitcherKeyDown({ key, modifiers: { cmd: false, ctrl: false, alt: false, shift: false, ...modifiers } } as unknown as EventPayload)
const release = (key: string, modifiers: Partial<NonNullable<EventPayload['modifiers']>> = {}) =>
  handleSwitcherKeyUp({ key, modifiers: { cmd: false, ctrl: false, alt: false, shift: false, ...modifiers } } as unknown as EventPayload)

/** Three threads used c, then b, then a: a is on screen, b is previous, c is behind it. */
function seed(prefix: string) {
  const [a, b, c] = [`${prefix}-a`, `${prefix}-b`, `${prefix}-c`]
  set({ threads: [thread(a), thread(b), thread(c)], selectedId: a, selectedMachineId: undefined })
  recordThreadUse({ id: c })
  recordThreadUse({ id: b })
  recordThreadUse({ id: a })
  return { a, b, c }
}

let restore: (() => void) | null = null
beforeEach(() => {
  restore = setKeyPlatform('darwin')
  setNav({ page: 'home', settingsOpen: false, paletteOpen: false, sessions: null, archived: null, handoff: null })
})
afterEach(() => {
  cancelSwitcher()
  setCommandBinding(SWITCHER_COMMAND, 'mod+o')
  restore?.(); restore = null
})

describe('recent-thread switcher', () => {
  test('a tap bounces to the previous thread, and the next tap bounces back', () => {
    const { a, b } = seed('tap')
    expect(press('o', { cmd: true })).toBe(true)
    expect(getSwitcherSession()?.index).toBe(1)
    expect(getSwitcherSession()?.shown).toBe(false)
    // Releasing the key while ⌘ is still down is not the release that commits.
    expect(release('o', { cmd: true })).toBe(false)
    expect(getState().selectedId).toBe(a)
    expect(release('cmd')).toBe(true)
    expect(getState().selectedId).toBe(b)
    expect(getSwitcherSession()).toBeNull()
    // The order updated on the switch, so a second tap returns.
    recordThreadUse({ id: b })
    press('o', { cmd: true })
    release('cmd')
    expect(getState().selectedId).toBe(a)
  })

  test('holding and pressing again walks the list; Escape cancels without moving', () => {
    const { a, c } = seed('hold')
    press('o', { cmd: true })
    press('o', { cmd: true })
    expect(getSwitcherSession()?.shown).toBe(true)
    expect(getSwitcherSession()?.entries[getSwitcherSession()!.index]?.id).toBe(c)
    press('o', { cmd: true, shift: true })
    expect(getSwitcherSession()?.index).toBe(1)
    expect(press('escape', { cmd: true })).toBe(true)
    expect(getSwitcherSession()).toBeNull()
    expect(getState().selectedId).toBe(a)
    release('cmd')
    expect(getState().selectedId).toBe(a)
  })

  test('arrows and Tab walk while held, Enter commits', () => {
    const { c } = seed('arrows')
    press('o', { cmd: true })
    press('down', { cmd: true })
    expect(getSwitcherSession()?.index).toBe(2)
    press('tab', { cmd: true, shift: true })
    expect(getSwitcherSession()?.index).toBe(1)
    press('down', { cmd: true })
    expect(press('enter', { cmd: true })).toBe(true)
    expect(getState().selectedId).toBe(c)
  })

  test('a thread archived since use never appears', () => {
    const { a, b, c } = seed('archived')
    set({ threads: [thread(a), thread(b, 'archived'), thread(c)] })
    press('o', { cmd: true })
    expect(getSwitcherSession()?.entries.map((entry) => entry.id)).toEqual([a, c])
    release('cmd')
    expect(getState().selectedId).toBe(c)
  })

  test('a custom binding without a hold modifier switches at once', () => {
    const { b } = seed('bare')
    setCommandBinding(SWITCHER_COMMAND, 'shift+o')
    expect(press('o', { shift: true })).toBe(true)
    expect(getSwitcherSession()).toBeNull()
    expect(getState().selectedId).toBe(b)
  })

  test('an Alt binding holds on Alt; the default chord no longer answers', () => {
    const { b } = seed('alt')
    setCommandBinding(SWITCHER_COMMAND, 'alt+o')
    expect(press('o', { cmd: true })).toBe(false)
    expect(press('o', { alt: true })).toBe(true)
    expect(release('o', { alt: true })).toBe(false)
    expect(release('alt')).toBe(true)
    expect(getState().selectedId).toBe(b)
  })

  test('with nowhere to go the chord is consumed and nothing opens', () => {
    set({ threads: [thread('only')], selectedId: 'only', selectedMachineId: undefined })
    recordThreadUse({ id: 'only' })
    expect(press('o', { cmd: true })).toBe(true)
    expect(getSwitcherSession()).toBeNull()
    expect(getState().selectedId).toBe('only')
  })

  test('the preview does not start over Settings or the palette', () => {
    seed('guarded')
    setNav({ settingsOpen: true })
    expect(press('o', { cmd: true })).toBe(false)
    setNav({ settingsOpen: false, paletteOpen: true })
    expect(press('o', { cmd: true })).toBe(false)
    expect(getSwitcherSession()).toBeNull()
  })
})
