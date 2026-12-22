import { expect, test } from 'bun:test'
import { stepTurn } from './turnStep.ts'

test('stepping moves one user turn and passes through at either end', () => {
  const ids = ['a', 'b', 'c']
  expect(stepTurn(ids, 'b', -1)).toBe('a')
  expect(stepTurn(ids, 'b', 1)).toBe('c')
  expect(stepTurn(ids, 'a', -1)).toBeNull()
  expect(stepTurn(ids, 'c', 1)).toBeNull()
  expect(stepTurn([], null, 1)).toBeNull()
})
test('with no active turn, stepping enters from the nearest end', () => {
  expect(stepTurn(['a', 'b'], null, -1)).toBe('b')
  expect(stepTurn(['a', 'b'], null, 1)).toBe('a')
  expect(stepTurn(['a', 'b'], 'gone', 1)).toBe('a')
})
