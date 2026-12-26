import { expect, test } from 'bun:test'
import { deleteSpaceSpoken, shouldMoveAfterDeleteSpace } from './deleteSpaceSpoken.ts'

test('delete space progress names the pinned space and stays quiet idle', () => {
  expect(deleteSpaceSpoken(null)).toBe('')
  expect(deleteSpaceSpoken('Side Projects')).toBe('Deleting Side Projects.')
})

test('a switch during delete wins over the completion move', () => {
  const press = { wasActive: true, pressGeneration: 4, pinnedId: 'a', movedTo: 'b' }
  // No switch: the stale saved id still falls back to the move target.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 4, currentSpaceId: 'gone' })).toBe(true)
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 4, currentSpaceId: 'a' })).toBe(true)
  // Switched to C while the call ran: stay on C.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 5, currentSpaceId: 'c' })).toBe(false)
  // Switched away and back to the deleted space: move to the target.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 6, currentSpaceId: 'a' })).toBe(true)
  // Already on the target, for example the follow rule moved the open view there.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 5, currentSpaceId: 'b' })).toBe(true)
  // Deleting a space that was not active never moves the reader.
  expect(shouldMoveAfterDeleteSpace({ ...press, wasActive: false, currentGeneration: 4, currentSpaceId: 'c' })).toBe(false)
  // Unless they switched into the deleted space during the call.
  expect(shouldMoveAfterDeleteSpace({ ...press, wasActive: false, currentGeneration: 5, currentSpaceId: 'a' })).toBe(true)
})
