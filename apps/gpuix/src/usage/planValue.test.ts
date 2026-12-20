import { expect, test } from 'bun:test'
import { cleanPrices, combinedMultiple, effectivePrice, knownPlanPrice, migrateLegacy, valueMultiple } from './planValue.ts'

test('two agents with different plan prices show separate and combined multiples', () => {
  // 30 days: each monthly price is the period cost.
  expect(valueMultiple(400, 20, '30')).toBe(20)
  expect(valueMultiple(600, 200, '30')).toBe(3)
  expect(combinedMultiple([{ cost: 400, monthly: 20 }, { cost: 600, monthly: 200 }], '30')).toBeCloseTo(1000 / 220)
  // An agent with no price stays out of the combined figure.
  expect(combinedMultiple([{ cost: 400, monthly: 20 }, { cost: 600, monthly: null }], '30')).toBe(20)
  expect(combinedMultiple([{ cost: 400, monthly: null }], '30')).toBeNull()
  expect(combinedMultiple([{ cost: 400, monthly: 20 }], 'all')).toBeNull()
})

test('a price set by hand wins over a read price, clearing it falls back', () => {
  const table = { codex: { plus: 20 } }
  expect(knownPlanPrice('codex', 'Plus', table)).toBe(20)
  expect(knownPlanPrice('codex', 'Pro', table)).toBeNull()
  expect(knownPlanPrice('codex', undefined, table)).toBeNull()
  // No list price is guessed without an evidenced table entry.
  expect(knownPlanPrice('codex', 'Plus')).toBeNull()
  expect(effectivePrice(undefined, 20)).toEqual({ price: 20, source: 'read' })
  expect(effectivePrice(25, 20)).toEqual({ price: 25, source: 'set' })
  expect(effectivePrice(undefined, null)).toBeNull()
})

test('the old single plan cost migrates once, or stays unassigned', () => {
  expect(migrateLegacy(200, ['codex'])).toEqual({ prices: { codex: 200 }, unassigned: null })
  expect(migrateLegacy(200, ['codex', 'claude-code'])).toEqual({ prices: {}, unassigned: 200 })
  expect(migrateLegacy(200, [])).toEqual({ prices: {}, unassigned: 200 })
  expect(migrateLegacy(null, ['codex'])).toEqual({ prices: {}, unassigned: null })
  expect(migrateLegacy(0, ['codex'])).toEqual({ prices: {}, unassigned: null })
})

test('stored prices keep only usable numbers', () => {
  expect(cleanPrices({ codex: 20, omp: 'nope', pi: -5, cursor: 0 })).toEqual({ codex: 20 })
  expect(cleanPrices(null)).toEqual({})
  expect(cleanPrices(200)).toEqual({})
})
