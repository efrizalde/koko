import { describe, expect, test } from 'bun:test'
import { projectPaneSpoken } from './projectPaneSpoken.ts'

describe('projectPaneSpoken', () => {
  test('first load speaks, failed first load stays silent beside its alert', () => {
    expect(projectPaneSpoken(false, false, false, false, 0)).toBe('Loading project notes.')
    expect(projectPaneSpoken(false, true, false, false, 0)).toBe('')
  })

  test('settled line names brief, setup, and memory, singular and plural', () => {
    expect(projectPaneSpoken(true, false, true, true, 3))
      .toBe('Project notes ready. Brief saved, setup note saved, 3 memory notes.')
    expect(projectPaneSpoken(true, false, true, false, 1))
      .toBe('Project notes ready. Brief saved, no setup note, 1 memory note.')
  })

  test('nothing saved yet still settles, and a failure beside rows keeps the line', () => {
    expect(projectPaneSpoken(true, false, false, false, 0))
      .toBe('Project notes ready. No brief, no setup note, 0 memory notes.')
    expect(projectPaneSpoken(true, true, true, true, 2))
      .toBe('Project notes ready. Brief saved, setup note saved, 2 memory notes.')
  })
})
