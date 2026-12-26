import { describe, expect, test } from 'bun:test'
import { forkFromTurnSpoken } from './forkFromTurnSpoken.ts'

describe('forkFromTurnSpoken', () => {
  test('speaks busy choice and failure, stays silent idle', () => {
    expect(forkFromTurnSpoken({ busy: null, error: null })).toBe('')
    expect(forkFromTurnSpoken({ busy: 'worktree', error: null })).toBe('Forking into a new worktree.')
    expect(forkFromTurnSpoken({ busy: 'local', error: null })).toBe('Forking into the same folder.')
    expect(forkFromTurnSpoken({ busy: 'local', error: 'Could not fork this thread' })).toBe('Could not fork this thread.')
    expect(forkFromTurnSpoken({ busy: null, error: 'Try again.' })).toBe('Try again.')
  })
})
