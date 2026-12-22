import { expect, test } from 'bun:test'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { THEMES } from '../theme.ts'
import { controlsFor } from './controls.ts'

test('dark interactions use lime with carbon marks on solid fills', () => {
  const c = controlsFor(THEMES.dark)
  for (const color of [c.accent, c.primary.fg, c.chip.selFg, c.segmented.selFg, c.iconButton.activeFg,
    c.check.on, c.slider.fill, c.switch.on, c.send.bg]) {
    expect(color).toBe(KOKO_COLORS.lime)
  }
  expect(c.check.tick).toBe(KOKO_COLORS.carbon)
  expect(c.switch.onThumb).toBe(KOKO_COLORS.carbon)
  expect(c.primary.bg).toBe('rgba(216, 247, 149, 0.16)')
  expect(c.focus).toBe('rgba(216, 247, 149, 0.85)')
})

test('light interactions retain blue with white marks', () => {
  const c = controlsFor(THEMES.light)
  expect(c.primary.bg).toBe('rgba(1, 105, 204, 0.11)')
  expect(c.primary.fg).toBe('#0160bd')
  expect(c.check.on).toBe('#0169cc')
  expect(c.check.tick).toBe('#ffffff')
  expect(c.switch.on).toBe('#0169cc')
  expect(c.switch.onThumb).toBe('#ffffff')
})
