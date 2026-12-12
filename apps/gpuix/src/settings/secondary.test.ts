import { expect, test } from 'bun:test'
import { keepAwakeDescription } from './secondary.tsx'

test('the keep-awake row explains battery cost and reports the hold state', () => {
  const base = keepAwakeDescription('released')
  expect(base).toContain('Uses more battery')
  expect(base).toContain('sleep you ask for still works')
  expect(keepAwakeDescription(undefined)).toBe(base)
  expect(keepAwakeDescription('held')).toBe(`${base} Holding it awake now.`)
  expect(keepAwakeDescription('unsupported')).toBe(`${base} Not available on this computer.`)
})
