import { expect, test } from 'bun:test'
import { backgroundActivitySpoken } from './backgroundActivitySpoken.ts'

test('background activity speaks reading, counts, keep awake, and failure', () => {
  const base = { counts: null, keepAwake: undefined, error: null } as const
  expect(backgroundActivitySpoken(base)).toBe('Reading what is running.')
  expect(backgroundActivitySpoken({ ...base, error: 'Could not read what is running' }))
    .toBe('Could not read what is running.')
  const counts = { liveSessions: 1, idleSessions: 2, terminals: 1, connections: 3 }
  expect(backgroundActivitySpoken({ ...base, counts }))
    .toBe('Right now: 1 agent running, 2 idle, kept warm, 1 shell open, 3 clients connected.')
  expect(backgroundActivitySpoken({ ...base, counts, keepAwake: 'held' }))
    .toBe('Right now: 1 agent running, 2 idle, kept warm, 1 shell open, 3 clients connected. Holding it awake now.')
  expect(backgroundActivitySpoken({ ...base, counts, keepAwake: 'unsupported' }))
    .toContain('Keep awake is not available on this computer.')
  expect(backgroundActivitySpoken({ ...base, counts, keepAwake: 'released', error: 'Read failed.' }))
    .toBe('Right now: 1 agent running, 2 idle, kept warm, 1 shell open, 3 clients connected. Read failed.')
})
