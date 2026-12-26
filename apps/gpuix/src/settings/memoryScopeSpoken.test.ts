import { expect, test } from 'bun:test'
import { MEMORY_NOTHING_SAVED, MEMORY_UNSUPPORTED, memoryScopeSpoken } from './memoryScopeSpoken.ts'

test('memory scope speaks reading, unsupported, empty, then name and description', () => {
  expect(memoryScopeSpoken({ loaded: false, unsupported: false, name: null, description: null })).toBe('Reading memories.')
  expect(memoryScopeSpoken({ loaded: true, unsupported: true, name: null, description: null })).toBe(MEMORY_UNSUPPORTED)
  expect(memoryScopeSpoken({ loaded: true, unsupported: false, name: null, description: null })).toBe(MEMORY_NOTHING_SAVED)
  expect(memoryScopeSpoken({ loaded: true, unsupported: false, name: 'About you', description: '3 memories. Shared by every Pal.' })).toBe('About you. 3 memories. Shared by every Pal.')
  expect(memoryScopeSpoken({ loaded: true, unsupported: false, name: 'Vega', description: '1 memory. Only this Pal reads them. Memory is off for it.' })).toBe('Vega. 1 memory. Only this Pal reads them. Memory is off for it.')
})
