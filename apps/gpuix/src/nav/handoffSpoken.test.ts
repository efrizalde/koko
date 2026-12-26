import { expect, test } from 'bun:test'
import { handoffSpoken } from './handoffSpoken.ts'

const idle = { error: null, busyName: null } as const

test('hand off dialog speaks the pinned agent and the failure, and stays quiet idle', () => {
  expect(handoffSpoken(idle)).toBe('')
  expect(handoffSpoken({ ...idle, busyName: 'Codex' })).toBe('Handing off to Codex.')
  expect(handoffSpoken({ error: 'Could not hand off', busyName: null })).toBe('Could not hand off.')
  expect(handoffSpoken({ error: 'Could not hand off. Try again.', busyName: 'Codex' })).toBe('Could not hand off. Try again.')
  expect(handoffSpoken({ error: '  ', busyName: 'Codex' })).toBe('Handing off to Codex.')
})
