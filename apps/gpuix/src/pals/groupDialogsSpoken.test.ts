import { expect, test } from 'bun:test'
import { createGroupSpoken, deleteGroupSpoken } from './groupDialogsSpoken.ts'

const idle = { creating: null, error: '', problems: [] as string[] }

test('create group speaks validation, creating, then failure, idle silent', () => {
  expect(createGroupSpoken(idle)).toBe('')
  expect(createGroupSpoken({ ...idle, problems: ['Add a name', 'Pick at least one Pal'] })).toBe('Add a name. Pick at least one Pal.')
  expect(createGroupSpoken({ ...idle, problems: ['Pick at least one Pal'] })).toBe('Pick at least one Pal.')
  expect(createGroupSpoken({ ...idle, creating: 'Launch team', error: 'old', problems: ['Add a name'] })).toBe('Creating the Launch team group.')
  expect(createGroupSpoken({ ...idle, error: 'Could not create the group.', problems: ['Add a name'] })).toBe('Could not create the group.')
  expect(createGroupSpoken({ ...idle, error: 'Could not create the group' })).toBe('Could not create the group.')
})

test('delete group speaks deleting by name, idle silent for the toast result', () => {
  expect(deleteGroupSpoken({ deleting: null })).toBe('')
  expect(deleteGroupSpoken({ deleting: 'Launch team' })).toBe('Deleting Launch team.')
})
