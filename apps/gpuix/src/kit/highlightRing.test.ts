// The keyboard-highlight ring (#740): the highlighted row is ringed in the
// theme's focus colour, the current row is background only, and neither
// state changes the row's box.
import { expect, test } from 'bun:test'
import type { Theme } from '../theme.ts'
import { highlightRing, rowHighlightStyle } from './highlightRing.ts'

const theme = (vars: Record<string, string>) => ({ v: (name: string) => vars[name] ?? '' }) as unknown as Theme
const light = theme({ '--color-border-focus': '#0169cc', '--sidebar-accent-active': 'rgba(21, 21, 21, 0.04)' })
const dark = theme({ '--color-border-focus': 'rgba(51, 134, 214, 0.7)', '--sidebar-accent-active': 'rgba(241, 240, 234, 0.06)' })

test('the ring is a 2 px inset shadow in the theme focus colour, in both themes', () => {
  for (const [t, color] of [[light, '#0169cc'], [dark, 'rgba(51, 134, 214, 0.7)']] as const) {
    expect(highlightRing(t)).toEqual([
      { offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 2, color, inset: true },
    ])
  }
})

test('the current row is background only and the highlighted row adds the ring', () => {
  expect(rowHighlightStyle(light, {})).toEqual({})
  expect(rowHighlightStyle(light, { current: true })).toEqual({
    backgroundColor: 'rgba(21, 21, 21, 0.04)',
  })
  expect(rowHighlightStyle(light, { highlighted: true })).toEqual({
    backgroundColor: 'rgba(21, 21, 21, 0.04)',
    boxShadow: highlightRing(light),
  })
  // Highlight on the current row itself: same background, ring on top.
  expect(rowHighlightStyle(dark, { highlighted: true, current: true })).toEqual({
    backgroundColor: 'rgba(241, 240, 234, 0.06)',
    boxShadow: highlightRing(dark),
  })
})

test('highlight paint carries no layout properties, so row size cannot change', () => {
  const style = rowHighlightStyle(light, { highlighted: true, current: true })
  expect(Object.keys(style).sort()).toEqual(['backgroundColor', 'boxShadow'])
})
