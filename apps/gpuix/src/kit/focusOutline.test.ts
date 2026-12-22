// The keyboard focus outline on accent-filled controls: a checked switch
// and a primary button carry the accent as their fill, so their ring needs
// a surface gap to stay visible; every other control keeps the touching
// ring it already had.
import { expect, test } from 'bun:test'
import { focusVisibleOutline } from './focusOutline.ts'

// The focus colours of the light and dark control tokens (`kit/controls.ts`).
const LIGHT_FOCUS = 'rgba(1, 105, 204, 0.85)'
const DARK_FOCUS = 'rgba(51, 134, 214, 0.85)'

test('a checked switch and a primary button get a 2 px gap between fill and ring, in both themes', () => {
  for (const color of [LIGHT_FOCUS, DARK_FOCUS]) {
    expect(focusVisibleOutline(color, true)).toEqual({ outlineWidth: 2, outlineColor: color, outlineOffset: 2 })
  }
})

test('an unchecked switch and a secondary button keep the touching ring', () => {
  for (const color of [LIGHT_FOCUS, DARK_FOCUS]) {
    expect(focusVisibleOutline(color, false)).toEqual({ outlineWidth: 2, outlineColor: color, outlineOffset: 0 })
  }
})

test('the outline carries paint only, so focus cannot shift layout', () => {
  expect(Object.keys(focusVisibleOutline(LIGHT_FOCUS, true)).sort()).toEqual(['outlineColor', 'outlineOffset', 'outlineWidth'])
})
