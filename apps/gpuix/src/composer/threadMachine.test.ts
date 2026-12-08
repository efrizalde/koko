// An open remote thread's composer reads its own machine's agents and accounts:
// the open copy carries no machine id, so scoping fills the owner in first.
import { expect, test } from 'bun:test'
import type { StateThread } from '../machines/merged.ts'
import { withOwnerMachine } from './threadMachine.ts'

const thread = (fields: Partial<StateThread>) => fields as StateThread

test('an open copy without a machine id is scoped to its owner', () => {
  const open = thread({ id: 'remote', status: 'running' })
  const scoped = withOwnerMachine(open, 'instabox')
  expect(scoped.machineId).toBe('instabox')
  expect(scoped.id).toBe('remote')
  expect(scoped.status).toBe('running')
  // The open copy itself is left alone: the transcript keeps folding events into it.
  expect(open.machineId).toBeUndefined()
})

test('a local thread is returned untouched', () => {
  const local = thread({ id: 'local' })
  expect(withOwnerMachine(local, undefined)).toBe(local)
})

test('a thread that already names its machine keeps it', () => {
  const listed = thread({ id: 'remote', machineId: 'instabox' })
  expect(withOwnerMachine(listed, 'instabox')).toBe(listed)
  // Scoping only fills a missing owner; it never re-homes a thread that names one.
  expect(withOwnerMachine(listed, 'other')).toBe(listed)
})
