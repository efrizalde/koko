// Reasoning effort from the keyboard (#494): the offered range, one step
// within it, and the surfaces the pair stands down for.
import { expect, test } from 'bun:test'
import { effortKeyAllowed, effortRange, stepEffort, type EffortKeySurface } from './effortStep.ts'
import type { ProviderModel } from '../../../../packages/koko-client/src/types.ts'

const model: ProviderModel = { id: 'm', display_name: 'Model', efforts: ['low', 'medium', 'high', 'max'], default_effort: 'medium' }

test('the range is the model efforts with the picked or default value in force', () => {
  expect(effortRange({ current: model, model: 'm' })).toMatchObject({ steps: ['low', 'medium', 'high', 'max'], value: 'medium' })
  expect(effortRange({ current: model, model: 'm', effort: 'high' }).value).toBe('high')
  // No model picked: the agent's supported list is the range.
  expect(effortRange({ current: undefined, fallbackEfforts: ['low', 'high'] }).steps).toEqual(['low', 'high'])
  // A picked model with no efforts offers none, never the fallback list.
  expect(effortRange({ current: { id: 'm', display_name: 'Model' }, model: 'm', fallbackEfforts: ['low', 'high'] }).steps).toEqual([])
})

test('a variant narrows the range to its own efforts', () => {
  const variantModel: ProviderModel = {
    ...model,
    variants: [
      { id: 'm', params: {}, efforts: ['low', 'high'], default_effort: 'low' },
      { id: 'm-fast', params: {}, efforts: ['medium', 'max'], default_effort: 'max' },
    ],
  }
  expect(effortRange({ current: variantModel, model: 'm-fast' })).toMatchObject({ steps: ['medium', 'max'], value: 'max' })
})

test('refused steps drop out, a refused current stays to step away from', () => {
  const refusals = { efforts: [{ model: 'm', effort: 'high' }] }
  const range = effortRange({ current: model, model: 'm', effort: 'medium', refusals })
  expect(range.steps).toEqual(['low', 'medium', 'max'])
  expect(stepEffort(range, 'medium', 1)).toBe('max')
  const refusedCurrent = effortRange({ current: model, model: 'm', effort: 'high', refusals })
  expect(refusedCurrent.steps).toEqual(['low', 'medium', 'high', 'max'])
  expect(stepEffort(refusedCurrent, 'high', -1)).toBe('medium')
  expect(stepEffort(refusedCurrent, 'medium', 1)).toBe('max')
})

test('each press steps once and stops at the ends of the range', () => {
  const range = effortRange({ current: model, model: 'm', effort: 'medium' })
  expect(stepEffort(range, 'medium', 1)).toBe('high')
  expect(stepEffort(range, 'medium', -1)).toBe('low')
  expect(stepEffort(range, 'max', 1)).toBeNull()
  expect(stepEffort(range, 'low', -1)).toBeNull()
  // A stale value outside the range enters at the near end.
  expect(stepEffort(range, 'ultra', 1)).toBe('low')
  expect(stepEffort(range, null, -1)).toBe('max')
  expect(stepEffort({ steps: [], refused: new Set() }, null, 1)).toBeNull()
  expect(stepEffort({ steps: ['only'], refused: new Set() }, 'only', 1)).toBeNull()
})

const composerSurface: EffortKeySurface = {
  readOnly: false,
  paneFocused: true,
  paneFrozen: false,
  pageHome: true,
  settingsOpen: false,
  paletteOpen: false,
  navOverlayOpen: false,
  overlayOpen: false,
  chatTabActive: true,
  terminalFocused: false,
  dockFocused: false,
  editorFocused: false,
  cardFocused: false,
  otherEditableFocused: false,
  composing: false,
  canPickModel: true,
}

test('the pair acts on the composer surface and stands down everywhere it must', () => {
  expect(effortKeyAllowed(composerSurface)).toBe(true)
  // A terminal, a preview or other tab, the dock, a file editor, a request
  // card, and any other text field keep the keys.
  for (const blocked of [
    { terminalFocused: true },
    { chatTabActive: false },
    { dockFocused: true },
    { editorFocused: true },
    { cardFocused: true },
    { otherEditableFocused: true },
    { composing: true },
    { settingsOpen: true },
    { paletteOpen: true },
    { overlayOpen: true },
    { navOverlayOpen: true },
    { pageHome: false },
    { paneFocused: false },
    { paneFrozen: true },
    { readOnly: true },
    { canPickModel: false },
  ]) {
    expect(effortKeyAllowed({ ...composerSurface, ...blocked })).toBe(false)
  }
})
