// Effort stepping: bounds clamp, wheel travel makes one detent at a time,
// and momentum after a step cannot race through the levels.
import { expect, test } from 'bun:test'
import { filledBars, freshWheelState, previewLevel, stepEffort, WHEEL_DETENT, wheelStep } from './effortStep.ts'

const LEVELS = ['low', 'medium', 'high', 'xhigh']

test('stepping moves one level and stops at the bounds', () => {
  expect(stepEffort(LEVELS, 'medium', 1)).toBe('high')
  expect(stepEffort(LEVELS, 'medium', -1)).toBe('low')
  expect(stepEffort(LEVELS, 'xhigh', 1)).toBeNull()
  expect(stepEffort(LEVELS, 'low', -1)).toBeNull()
  expect(stepEffort(LEVELS, 'unknown', 1)).toBeNull()
  expect(stepEffort(LEVELS, null, 1)).toBeNull()
})

test('small trackpad deltas accumulate to one detent', () => {
  let state = freshWheelState()
  let step: number = 0
  for (let i = 0; i < 5; i++) ({ step, state } = wheelStep(state, -10, 1000 + i))
  expect(step).toBe(1)
  expect(state.accumulated).toBe(0)
})

test('a discrete wheel notch steps once, scroll-down steps down', () => {
  const up = wheelStep(freshWheelState(), -120, 0)
  expect(up.step).toBe(1)
  const down = wheelStep(freshWheelState(), 120, 0)
  expect(down.step).toBe(-1)
  expect(wheelStep(freshWheelState(), 0, 0).step).toBe(0)
})

test('momentum inside the refractory window is dropped', () => {
  const first = wheelStep(freshWheelState(), -WHEEL_DETENT, 1000)
  expect(first.step).toBe(1)
  const momentum = wheelStep(first.state, -WHEEL_DETENT, 1050)
  expect(momentum.step).toBe(0)
  const after = wheelStep(first.state, -WHEEL_DETENT, 1200)
  expect(after.step).toBe(1)
})

test('bars fill to the current level', () => {
  expect(filledBars(LEVELS, 'low')).toBe(1)
  expect(filledBars(LEVELS, 'xhigh')).toBe(4)
  expect(filledBars(LEVELS, 'unknown')).toBe(0)
  expect(filledBars(LEVELS, null)).toBe(0)
})

test('the hover preview maps pointer position to a level', () => {
  expect(previewLevel(LEVELS, 0)).toBe('low')
  expect(previewLevel(LEVELS, 0.3)).toBe('medium')
  expect(previewLevel(LEVELS, 0.99)).toBe('xhigh')
  expect(previewLevel(LEVELS, 2)).toBe('xhigh')
  expect(previewLevel([], 0.5)).toBeNull()
})
