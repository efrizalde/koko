// The palette's machine filter: scope matching for local and remote
// threads, the keyboard step, when rows name their machine, and the
// offline or gone chosen machine.
import { expect, test } from 'bun:test'
import {
  matchesPaletteMachine,
  nextPaletteMachineFilter,
  paletteMachineOptions,
  paletteMachineScope,
  paletteMachineStep,
  paletteThreadMachineId,
  showPaletteMachineNames,
  type PaletteMachineOption,
} from './paletteMachines.ts'

const local: PaletteMachineOption = { machineId: 'desk', name: 'Desk', isLocal: true, offline: false }
const studio: PaletteMachineOption = { machineId: 'studio', name: 'Studio', isLocal: false, offline: false }
const options = [local, studio]

test('a single machine offers no filter; several offer each by name', () => {
  expect(paletteMachineOptions([local])).toEqual([])
  expect(paletteMachineOptions([])).toEqual([])
  expect(paletteMachineOptions(options).map((option) => option.name)).toEqual(['Desk', 'Studio'])
})

test('all machines lists every thread; one machine lists only its own, local included', () => {
  // A local thread carries no machine id; a remote one carries its owner's.
  expect(paletteThreadMachineId(undefined, 'desk')).toBe('desk')
  expect(paletteThreadMachineId('studio', 'desk')).toBe('studio')
  expect(matchesPaletteMachine(null, undefined, 'desk')).toBe(true)
  expect(matchesPaletteMachine(null, 'studio', 'desk')).toBe(true)
  expect(matchesPaletteMachine('desk', undefined, 'desk')).toBe(true)
  expect(matchesPaletteMachine('desk', 'studio', 'desk')).toBe(false)
  expect(matchesPaletteMachine('studio', 'studio', 'desk')).toBe(true)
  expect(matchesPaletteMachine('studio', undefined, 'desk')).toBe(false)
  // Before the local machine is known, a local thread is not a remote one.
  expect(matchesPaletteMachine('studio', undefined, undefined)).toBe(false)
})

test('rows name their machine only while the scope spans machines', () => {
  expect(showPaletteMachineNames(null, options)).toBe(true)
  expect(showPaletteMachineNames('desk', options)).toBe(false)
  expect(showPaletteMachineNames('studio', options)).toBe(false)
  expect(showPaletteMachineNames(null, [local])).toBe(false)
  expect(showPaletteMachineNames(null, [])).toBe(false)
})

test('the choice steps through all, then each machine, wrapping both ways', () => {
  expect(nextPaletteMachineFilter(options, null, 1)).toBe('desk')
  expect(nextPaletteMachineFilter(options, 'desk', 1)).toBe('studio')
  expect(nextPaletteMachineFilter(options, 'studio', 1)).toBeNull()
  expect(nextPaletteMachineFilter(options, null, -1)).toBe('studio')
  expect(nextPaletteMachineFilter(options, 'desk', -1)).toBeNull()
  // A chosen machine that left the list steps back into the known scopes.
  expect(nextPaletteMachineFilter(options, 'gone', 1)).toBe('desk')
  expect(nextPaletteMachineFilter(options, 'gone', -1)).toBe('studio')
})

test('Ctrl+M steps the filter and Ctrl+Shift+M steps back; other chords do not', () => {
  expect(paletteMachineStep({ key: 'm', modifiers: { ctrl: true } })).toBe(1)
  expect(paletteMachineStep({ key: 'M', modifiers: { ctrl: true, shift: true } })).toBe(-1)
  expect(paletteMachineStep({ key: 'm', modifiers: {} })).toBeNull()
  expect(paletteMachineStep({ key: 'm', modifiers: { cmd: true } })).toBeNull()
  expect(paletteMachineStep({ key: 'm', modifiers: { ctrl: true, alt: true } })).toBeNull()
  expect(paletteMachineStep({ key: 'tab', modifiers: { ctrl: true } })).toBeNull()
})

test('a chosen machine going offline or leaving the list keeps its scope, marked', () => {
  expect(paletteMachineScope(null, options)).toEqual({ filter: null, selected: null, offline: false, gone: false })
  expect(paletteMachineScope('studio', options)).toEqual({ filter: 'studio', selected: studio, offline: false, gone: false })
  const away = [local, { ...studio, offline: true }]
  expect(paletteMachineScope('studio', away).offline).toBe(true)
  expect(paletteMachineScope('studio', away).gone).toBe(false)
  expect(paletteMachineScope('studio', [local])).toEqual({ filter: 'studio', selected: null, offline: false, gone: true })
})
