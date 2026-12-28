import { expect, test } from 'bun:test'
import {
  idleThreadNoteStatus,
  settleThreadNoteStatus,
  threadNoteSpoken,
  threadNoteStatusFor,
  updateThreadNoteStatus,
} from './threadNoteSpoken.ts'

const idle = { error: '', busy: false, saved: false }

test('thread note speaks saving, saved, and failures, and stays quiet idle', () => {
  expect(threadNoteSpoken(idle)).toBe('')
  expect(threadNoteSpoken({ ...idle, busy: true })).toBe('Saving the note.')
  expect(threadNoteSpoken({ ...idle, saved: true })).toBe('Note saved.')
  expect(threadNoteSpoken({ ...idle, error: 'Could not save the note' })).toBe('Could not save the note.')
  expect(threadNoteSpoken({ error: 'Could not load the note.', busy: true, saved: true })).toBe('Could not load the note.')
})

test('busy, saved, and error do not carry across a note switch', () => {
  const saving = updateThreadNoteStatus(idleThreadNoteStatus(0), 0, { busy: true })
  expect(threadNoteSpoken(threadNoteStatusFor(saving, 0))).toBe('Saving the note.')
  expect(threadNoteStatusFor(saving, 1)).toEqual(idleThreadNoteStatus(1))
  expect(threadNoteSpoken(threadNoteStatusFor(saving, 1))).toBe('')

  const failed = updateThreadNoteStatus(idleThreadNoteStatus(0), 0, { error: 'Could not save the note' })
  expect(threadNoteStatusFor(failed, 1)).toEqual(idleThreadNoteStatus(1))

  const saved = updateThreadNoteStatus(idleThreadNoteStatus(0), 0, { saved: true })
  expect(threadNoteStatusFor(saved, 1)).toEqual(idleThreadNoteStatus(1))
  // Switching back is a fresh generation, not the old status revived.
  expect(threadNoteStatusFor(saved, 2)).toEqual(idleThreadNoteStatus(2))
})

test('a save settling after a switch claims nothing on the next note', () => {
  // Save starts on generation 0, then the note switches to generation 1
  // and that note starts its own save.
  let status = updateThreadNoteStatus(idleThreadNoteStatus(0), 0, { busy: true })
  status = updateThreadNoteStatus(status, 1, { busy: true })
  // The first save now fails late and clears its busy flag.
  status = settleThreadNoteStatus(status, 0, { error: 'Could not save the note' })
  status = settleThreadNoteStatus(status, 0, { busy: false })
  expect(threadNoteStatusFor(status, 1)).toEqual({ generation: 1, busy: true, saved: false, error: '' })
  expect(threadNoteSpoken(threadNoteStatusFor(status, 1))).toBe('Saving the note.')

  // Same for a late success before the next note writes any status.
  let late = updateThreadNoteStatus(idleThreadNoteStatus(0), 0, { busy: true })
  late = settleThreadNoteStatus(late, 0, { saved: true })
  late = settleThreadNoteStatus(late, 0, { busy: false })
  expect(threadNoteSpoken(threadNoteStatusFor(late, 1))).toBe('')
})

test('a save settling on the same note still claims its result', () => {
  let status = updateThreadNoteStatus(idleThreadNoteStatus(0), 0, { busy: true })
  status = settleThreadNoteStatus(status, 0, { error: 'Could not save the note' })
  status = settleThreadNoteStatus(status, 0, { busy: false })
  expect(threadNoteStatusFor(status, 0)).toEqual({
    generation: 0, busy: false, saved: false, error: 'Could not save the note',
  })
  expect(threadNoteSpoken(threadNoteStatusFor(status, 0))).toBe('Could not save the note.')
})
