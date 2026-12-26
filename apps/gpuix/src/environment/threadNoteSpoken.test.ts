import { expect, test } from 'bun:test'
import { threadNoteSpoken } from './threadNoteSpoken.ts'

const idle = { error: '', busy: false, saved: false }

test('thread note speaks saving, saved, and failures, and stays quiet idle', () => {
  expect(threadNoteSpoken(idle)).toBe('')
  expect(threadNoteSpoken({ ...idle, busy: true })).toBe('Saving the note.')
  expect(threadNoteSpoken({ ...idle, saved: true })).toBe('Note saved.')
  expect(threadNoteSpoken({ ...idle, error: 'Could not save the note' })).toBe('Could not save the note.')
  expect(threadNoteSpoken({ error: 'Could not load the note.', busy: true, saved: true })).toBe('Could not load the note.')
})
