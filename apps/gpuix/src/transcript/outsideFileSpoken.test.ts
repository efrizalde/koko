import { afterEach, expect, test } from 'bun:test'
import {
  answerOutsideFileSpoken,
  deliverOutsideFileSpoken,
  outsideFileSpokenDelay,
  outsideFileSpokenHoldRemaining,
  outsideFileSpokenKey,
  outsideFileSpokenLine,
  resetOutsideFileSpoken,
} from './outsideFileSpoken.ts'

afterEach(resetOutsideFileSpoken)

test('the line is the exact title and footer choices in order', () => {
  expect(outsideFileSpokenLine({ path: '/tmp/x/plan.md', scratch: true, folder: true }))
    .toBe('Open /tmp/x/plan.md read-only? Choices: Cancel, Open once, Always allow this folder.')
  expect(outsideFileSpokenLine({ path: '/tmp/x/plan.md', scratch: false, folder: true }))
    .toBe('Open /tmp/x/plan.md read-only? Choices: Cancel, Always allow this folder, Open once.')
  expect(outsideFileSpokenLine({ path: '/tmp/x/plan.md', scratch: true, folder: false }))
    .toBe('Open /tmp/x/plan.md read-only? Choices: Cancel, Open once.')
})

test('the same path asked again is a new question, and a filled line holds before the next fill', () => {
  const first = { path: '/tmp/x/plan.md' }
  const second = { path: '/tmp/x/plan.md' }
  const firstKey = outsideFileSpokenKey(first)
  const secondKey = outsideFileSpokenKey(second)
  expect(outsideFileSpokenKey(first)).toBe(firstKey)
  expect(secondKey).not.toBe(firstKey)

  const line = 'Open /tmp/x/plan.md read-only? Choices: Cancel, Open once.'
  expect(outsideFileSpokenDelay(firstKey, line, 1_000)).toBe(50)
  deliverOutsideFileSpoken(firstKey, line, 1_050)
  expect(outsideFileSpokenDelay(firstKey, line, 1_100)).toBeNull()
  expect(outsideFileSpokenHoldRemaining(1_100)).toBe(550)
  expect(outsideFileSpokenDelay(secondKey, line, 1_100)).toBe(600)
  expect(outsideFileSpokenHoldRemaining(1_650)).toBe(0)
  expect(outsideFileSpokenDelay(secondKey, line, 1_650)).toBe(50)
})

test('answering before the fill silences only that question', () => {
  const firstKey = outsideFileSpokenKey({})
  const secondKey = outsideFileSpokenKey({})
  answerOutsideFileSpoken(firstKey)
  expect(outsideFileSpokenDelay(firstKey, 'First.', 1_000)).toBeNull()
  expect(outsideFileSpokenDelay(secondKey, 'Second.', 1_000)).toBe(50)
})
