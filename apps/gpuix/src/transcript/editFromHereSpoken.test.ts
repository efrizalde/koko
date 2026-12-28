import { describe, expect, test } from 'bun:test'
import { editFromHereSpoken } from './editFromHereSpoken.ts'

describe('editFromHereSpoken', () => {
  test('speaks busy choice and failure, stays silent idle', () => {
    expect(editFromHereSpoken({ busy: null, error: null })).toBe('')
    expect(editFromHereSpoken({ busy: 'keep', error: null })).toBe('Rewinding the conversation.')
    expect(editFromHereSpoken({ busy: 'revert', error: null })).toBe('Rewinding and restoring files.')
    expect(editFromHereSpoken({ busy: 'revert', error: 'Could not rewind this thread' })).toBe('Could not rewind this thread.')
    expect(editFromHereSpoken({ busy: null, error: 'Try again.' })).toBe('Try again.')
  })
})
