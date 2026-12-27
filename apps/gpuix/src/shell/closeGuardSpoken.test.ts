import { expect, test } from 'bun:test'
import { closeGuardSpoken } from './closeGuardSpoken.ts'

test('close guard question, busy line, and failure speak in order', () => {
  const files = {
    title: 'Save changes to notes.md?',
    body: 'Your edits are lost if you close without saving.',
    busy: null,
    error: '',
  }
  expect(closeGuardSpoken(files)).toBe(
    'Save changes to notes.md? Your edits are lost if you close without saving.',
  )
  expect(closeGuardSpoken({ ...files, busy: 'Saving your changes.' })).toBe('Saving your changes.')
  const failed = 'Failed to save notes.md. Your edits are kept; save again, or close without saving.'
  expect(closeGuardSpoken({ ...files, error: failed })).toBe(failed)
  // A repeat failure passes through the busy line, so the same words
  // transition again instead of staying silent.
  expect(closeGuardSpoken({ ...files, busy: 'Saving your changes.', error: '' })).toBe('Saving your changes.')
  expect(closeGuardSpoken({ ...files, error: failed })).toBe(failed)
})

test('close guard thread question gains its sentence stop', () => {
  const threads = {
    title: '2 threads are still working',
    body: 'Agents keep working after the window closes. Open Koko again to see what they did.',
    busy: null,
    error: '',
  }
  expect(closeGuardSpoken(threads)).toBe(
    '2 threads are still working. Agents keep working after the window closes. Open Koko again to see what they did.',
  )
  expect(closeGuardSpoken({ ...threads, busy: 'Stopping 2 threads.' })).toBe('Stopping 2 threads.')
  expect(closeGuardSpoken({ ...threads, busy: 'Stopping 2 threads.', error: 'Could not stop every thread.' })).toBe(
    'Could not stop every thread.',
  )
})
