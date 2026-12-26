import { expect, test } from 'bun:test'
import { artifactsSpoken } from './artifactsSpoken.ts'

const EMPTY = 'Preview a local file or check whether Claude has a publishing tool available.'

test('artifacts stay silent until loaded, beside the Working row and a failed load, then count shown', () => {
  expect(artifactsSpoken(false, true, 0, false, false, EMPTY)).toBe('')
  expect(artifactsSpoken(false, false, 0, false, false, EMPTY)).toBe('')
  expect(artifactsSpoken(true, true, 0, false, false, EMPTY)).toBe('')
  expect(artifactsSpoken(true, true, 3, true, false, EMPTY)).toBe('Loading artifacts.')
  expect(artifactsSpoken(true, false, 0, false, true, EMPTY)).toBe('')
  expect(artifactsSpoken(true, false, 0, false, false, EMPTY)).toBe(EMPTY)
  expect(artifactsSpoken(true, false, 1, false, false, EMPTY)).toBe('1 artifact shown.')
  expect(artifactsSpoken(true, false, 3, true, false, EMPTY)).toBe('3 artifacts shown. Earlier artifacts are available.')
  expect(artifactsSpoken(true, false, 3, false, true, EMPTY)).toBe('3 artifacts shown.')
})
