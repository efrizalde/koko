import { expect, test } from 'bun:test'
import { deleteSpaceSpoken, shouldMoveAfterDeleteSpace } from './deleteSpaceSpoken.ts'

test('delete space progress names the pinned space and stays quiet idle', () => {
  expect(deleteSpaceSpoken(null)).toBe('')
  expect(deleteSpaceSpoken('Side Projects')).toBe('Deleting Side Projects.')
})

test('a switch during delete wins over the completion move', () => {
  const press = { wasActive: true, pressGeneration: 4, pinnedId: 'a', movedTo: 'd' }
  // No switch: the stale saved id still falls back to the move target.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 4, currentSpaceId: 'gone', deliberateSpaceId: null })).toBe(true)
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 4, currentSpaceId: 'a', deliberateSpaceId: null })).toBe(true)
  // Switched to C while the call ran: stay on C.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 5, currentSpaceId: 'c', deliberateSpaceId: 'c' })).toBe(false)
  // Switched away and back to the deleted space: adoption let reconcile write
  // the rail fallback B over A, but the deliberate target still says A.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 6, currentSpaceId: 'b', deliberateSpaceId: 'a' })).toBe(true)
  // Already on the target, for example the follow rule moved the open view there.
  expect(shouldMoveAfterDeleteSpace({ ...press, currentGeneration: 5, currentSpaceId: 'd', deliberateSpaceId: 'd' })).toBe(true)
  // Deleting a space that was not active never moves the reader.
  expect(shouldMoveAfterDeleteSpace({ ...press, wasActive: false, currentGeneration: 4, currentSpaceId: 'c', deliberateSpaceId: null })).toBe(false)
  // Unless they switched into the deleted space during the call, where the
  // same reconcile fallback has already overwritten the saved id.
  expect(shouldMoveAfterDeleteSpace({ ...press, wasActive: false, currentGeneration: 5, currentSpaceId: 'b', deliberateSpaceId: 'a' })).toBe(true)
})
