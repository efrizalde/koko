import { describe, expect, test } from 'bun:test'
import { closeDirtySpoken } from './closeDirtySpoken.ts'

describe('closeDirtySpoken', () => {
  test('speaks busy action and landed result, stays silent idle', () => {
    expect(closeDirtySpoken({ busy: null, result: null })).toBe('')
    expect(closeDirtySpoken({ busy: { name: 'notes.md', overwrite: false }, result: null })).toBe('Saving notes.md.')
    expect(closeDirtySpoken({ busy: { name: 'notes.md', overwrite: true }, result: null })).toBe('Overwriting notes.md with your edits.')
    expect(closeDirtySpoken({ busy: null, result: 'Could not save notes.md. Your edits are kept here.' })).toBe('Could not save notes.md. Your edits are kept here.')
    expect(closeDirtySpoken({ busy: { name: 'notes.md', overwrite: false }, result: 'notes.md still has unsaved edits' })).toBe('notes.md still has unsaved edits.')
  })
})
