import { describe, expect, test } from 'bun:test'
import { DEFAULT_VARIANT_MATERIAL, resolveScope, type VariantMaterial } from '../platform/translucency.ts'
import { backingFor } from './windowMaterial.ts'

type Choice = 'solid' | 'window' | 'sidebar'
// A content opacity of 100 is Sidebar only (`resolveScope`), so a "whole window" at 100 is the highest it can be: 99.
const material = (choice: Choice, opacity: number, blur: number | null): VariantMaterial => ({
  ...DEFAULT_VARIANT_MATERIAL, material: choice === 'solid' ? 'solid' : 'translucent', sidebarOpacity: opacity, contentOpacity: choice === 'sidebar' ? 100 : Math.min(opacity, 99), blur,
})
const backing = (choice: Choice, opacity: number, blur: number | null, a11y = { reduceTransparency: false, increaseContrast: false }) => {
  const m = material(choice, opacity, blur)
  return backingFor(m, resolveScope(m, a11y, false))
}
const OPAQUE = { mode: 'opaque', radius: 0 } as const

describe('backingFor: the window is opaque exactly when nothing can show through', () => {
  const expectOpaque = (choice: Choice, opacity: number) =>
    choice === 'solid' || (choice === 'sidebar' && opacity === 100)

  for (const choice of ['solid', 'window', 'sidebar'] as const) for (const opacity of [15, 90, 100]) {
    test(`${choice} ${opacity}%`, () => {
      if (expectOpaque(choice, opacity)) {
        expect(backing(choice, opacity, 64)).toEqual(OPAQUE)
        expect(backing(choice, opacity, null)).toEqual(OPAQUE)
      } else {
        expect(backing(choice, opacity, 64)).toEqual({ mode: 'transparent', radius: 64 })
        expect(backing(choice, opacity, 12)).toEqual({ mode: 'transparent', radius: 12 })
        expect(backing(choice, opacity, null)).toEqual({ mode: 'blurred', radius: 0 })
      }
    })
  }

  test('Reduce transparency and Increase contrast win over any glass', () => {
    for (const choice of ['window', 'sidebar'] as const) for (const opacity of [15, 90, 100]) for (const blur of [64, null]) {
      expect(backing(choice, opacity, blur, { reduceTransparency: true, increaseContrast: false })).toEqual(OPAQUE)
      expect(backing(choice, opacity, blur, { reduceTransparency: false, increaseContrast: true })).toEqual(OPAQUE)
      expect(backing(choice, opacity, blur, { reduceTransparency: true, increaseContrast: true })).toEqual(OPAQUE)
    }
  })

  test('the default backing follows the platform material', () => {
    const m = DEFAULT_VARIANT_MATERIAL
    expect(backingFor(m, resolveScope(m, { reduceTransparency: false, increaseContrast: false }, false))).toEqual(m.material === 'solid' ? OPAQUE : m.blur === null ? { mode: 'blurred', radius: 0 } : { mode: 'transparent', radius: m.blur })
  })

  test('the backdrop stays active until both coats are fully opaque', () => {
    for (const [sidebarOpacity, contentOpacity] of [[0, 100], [99, 100], [100, 99], [100, 0]] as const) {
      expect(backingFor({ sidebarOpacity, contentOpacity, blur: 64 }, 'window')).toEqual({ mode: 'transparent', radius: 64 })
    }
    expect(backingFor({ sidebarOpacity: 100, contentOpacity: 100, blur: 64 }, 'window')).toEqual(OPAQUE)
  })

  test('Blur Auto (the standard material) is a supported backing wherever glass shows', () => {
    // KOKO_WINDOW_BLUR=auto pins this for the bench.
    expect(backing('sidebar', 90, null)).toEqual({ mode: 'blurred', radius: 0 })
    expect(backing('window', 15, null)).toEqual({ mode: 'blurred', radius: 0 })
  })
})
