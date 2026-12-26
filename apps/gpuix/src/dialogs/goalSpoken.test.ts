import { expect, test } from 'bun:test'
import { goalSpoken } from './goalSpoken.ts'

const idle = { error: '', action: null, over: false, loading: false } as const

test('goal dialog speaks loading, actions, the limit, and failures, and stays quiet idle', () => {
  expect(goalSpoken(idle)).toBe('')
  expect(goalSpoken({ ...idle, loading: true })).toBe('Loading the goal.')
  expect(goalSpoken({ ...idle, over: true })).toBe('Goal is too long. Shorten it to save.')
  expect(goalSpoken({ ...idle, action: 'save', over: true })).toBe('Saving the goal.')
  expect(goalSpoken({ ...idle, action: 'pause' })).toBe('Pausing the goal.')
  expect(goalSpoken({ ...idle, action: 'resume' })).toBe('Resuming the goal.')
  expect(goalSpoken({ ...idle, action: 'clear' })).toBe('Clearing the goal.')
  expect(goalSpoken({ ...idle, error: 'Could not save the goal', action: 'save' })).toBe('Could not save the goal.')
  expect(goalSpoken({ ...idle, error: 'Could not load the goal.', loading: true })).toBe('Could not load the goal.')
})
