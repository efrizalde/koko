import { describe, expect, test } from 'bun:test'
import { wcagContrast } from '../theme/catalog.ts'
import {
  OWN_BUBBLE_PRESETS,
  convergeOwnBubbleFill,
  normalizeOwnBubbleColor,
  ownBubblePresetFor,
} from './bubbleColor.ts'

// The default themes' ink: bone on carbon, carbon on bone.
const INKS = ['#f1f0ea', '#151515']

describe('your message color', () => {
  test('every preset converges to a fill the ink reads on, in both modes', () => {
    for (const preset of OWN_BUBBLE_PRESETS) {
      if (!preset.hex) continue
      for (const ink of INKS) {
        expect(wcagContrast(ink, convergeOwnBubbleFill(preset.hex, ink))).toBeGreaterThanOrEqual(4.5)
      }
    }
  })

  test('a strong custom color softens toward the ink side and keeps its hue family', () => {
    // Saturated blue under dark ink: paler blue, not gray and not the raw pick.
    const light = convergeOwnBubbleFill('#0169cc', '#151515')
    expect(light).not.toBe('#0169cc')
    expect(wcagContrast('#151515', light)).toBeGreaterThanOrEqual(4.5)
    // The same blue under light ink deepens instead.
    const dark = convergeOwnBubbleFill('#7aa2f7', '#f1f0ea')
    expect(wcagContrast('#f1f0ea', dark)).toBeGreaterThanOrEqual(4.5)
    // Mid gray converges either way.
    for (const ink of INKS) {
      expect(wcagContrast(ink, convergeOwnBubbleFill('#808080', ink))).toBeGreaterThanOrEqual(4.5)
    }
  })

  test('a color the ink already reads on is left alone', () => {
    expect(convergeOwnBubbleFill('#d8f795', '#151515')).toBe('#d8f795')
    expect(convergeOwnBubbleFill('#363f27', '#f1f0ea')).toBe('#363f27')
  })

  test('only a plain hex is a color, everything else is the default', () => {
    expect(normalizeOwnBubbleColor('#7AA2F7')).toBe('#7aa2f7')
    expect(normalizeOwnBubbleColor(' #7aa2f7 ')).toBe('#7aa2f7')
    expect(normalizeOwnBubbleColor(null)).toBeNull()
    expect(normalizeOwnBubbleColor('blue')).toBeNull()
    expect(normalizeOwnBubbleColor('#7aa2f')).toBeNull()
    expect(normalizeOwnBubbleColor(42)).toBeNull()
    expect(normalizeOwnBubbleColor({ hex: '#7aa2f7' })).toBeNull()
  })

  test('presets match by hex and a custom hex matches none', () => {
    expect(ownBubblePresetFor(null)?.id).toBe('default')
    expect(ownBubblePresetFor('#ff79c6')?.label).toBe('Pink')
    expect(ownBubblePresetFor('#0169cc')).toBeUndefined()
  })
})
