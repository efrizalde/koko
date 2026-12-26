import { describe, expect, test } from 'bun:test'
import { mapSpoken } from './mapSpoken.ts'

const EMPTY = 'No map yet. The map appears once the project has a repository to read.'

describe('mapSpoken', () => {
  test('first load and failed first load stay silent beside their own surfaces', () => {
    expect(mapSpoken(true, null, EMPTY)).toBe('')
    expect(mapSpoken(false, null, EMPTY)).toBe('')
  })

  test('a rebuild speaks instead of leaving a stale count standing', () => {
    expect(mapSpoken(true, { layout: 3, commands: 1, busy: 0, removed: 0 }, EMPTY)).toBe('Rebuilding map.')
  })

  test('settled counts name each section, singular and plural, empty sections omitted', () => {
    expect(mapSpoken(false, { layout: 12, commands: 4, busy: 3, removed: 2 }, EMPTY))
      .toBe('Project map ready. 12 layout areas, 4 commands, 3 busy areas, 2 removed or renamed.')
    expect(mapSpoken(false, { layout: 1, commands: 1, busy: 1, removed: 0 }, EMPTY))
      .toBe('Project map ready. 1 layout area, 1 command, 1 busy area.')
  })

  test('no map speaks the shared empty line word for word', () => {
    expect(mapSpoken(false, { layout: 0, commands: 0, busy: 0, removed: 0 }, EMPTY)).toBe(EMPTY)
  })
})
