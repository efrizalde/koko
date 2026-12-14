import { describe, expect, test } from 'bun:test'
import {
  burstParticles,
  effortDescription,
  effortTierStyle,
  fastModeStyle,
  resolveEffortTier,
  tierStepDirection,
  tierUpIntensity,
} from './effortVisuals.ts'

describe('effortVisuals', () => {
  test('maps known effort slugs to distinct semantic tiers and falls back smoothly by ratio', () => {
    expect(resolveEffortTier('low', 0, 4)).toBe('low')
    expect(resolveEffortTier('medium', 1, 4)).toBe('medium')
    expect(resolveEffortTier('high', 2, 4)).toBe('high')
    expect(resolveEffortTier('xhigh', 3, 4)).toBe('xhigh')
    expect(resolveEffortTier('X-High', 3, 4)).toBe('xhigh')
    expect(resolveEffortTier('max', 4, 5)).toBe('ultracode')
    expect(resolveEffortTier('Ultra', 5, 7)).toBe('ultra')
    expect(resolveEffortTier('Persistent', 6, 7)).toBe('persistent')
    expect(resolveEffortTier('ultracode', 4, 5)).toBe('ultracode')
    expect(resolveEffortTier('custom-top', 4, 5)).toBe('ultracode')
  })

  test('produces distinct light and dark palettes per tier with unique accents', () => {
    const slugs = ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']
    const darkAccents = new Set(slugs.map((s, i) => effortTierStyle(s, i, slugs.length, true).accent))
    const lightAccents = new Set(slugs.map((s, i) => effortTierStyle(s, i, slugs.length, false).accent))
    expect(darkAccents.size).toBe(slugs.length)
    expect(lightAccents.size).toBe(slugs.length)
    expect(effortTierStyle('high', 2, 4, true).accent).not.toBe(effortTierStyle('high', 2, 4, false).accent)
    expect(fastModeStyle(true).accent).not.toBe(fastModeStyle(false).accent)
  })

  test('tier step direction and intensity amplify upward transitions only', () => {
    expect(tierStepDirection(1, 2)).toBe('up')
    expect(tierStepDirection(2, 1)).toBe('down')
    expect(tierStepDirection(2, 2)).toBe('same')
    const lowStep = tierUpIntensity(1, 4, 1)
    const peakJump = tierUpIntensity(4, 4, 3)
    expect(lowStep).toBeGreaterThan(0.4)
    expect(peakJump).toBeGreaterThan(lowStep)
    expect(peakJump).toBeLessThanOrEqual(1)
  })

  test('burst particles scale count between 8 and 10 cleanly', () => {
    expect(burstParticles(0.55).length).toBe(8)
    expect(burstParticles(0.95).length).toBe(10)
  })

  test('a manually chosen maximum does not imply UltraCode mode', () => {
    expect(effortDescription('max')).not.toContain('UltraCode')
  })
})
