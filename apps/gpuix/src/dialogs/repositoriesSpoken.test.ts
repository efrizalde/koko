import { expect, test } from 'bun:test'
import { addRepositoriesSpoken, repositoriesSpoken } from './repositoriesSpoken.ts'

const idle = { error: '', action: null, removedLine: '', brokenLine: '' }

test('repositories results speak by name, error first', () => {
  expect(repositoriesSpoken(idle)).toBe('')
  expect(repositoriesSpoken({ ...idle, brokenLine: 'api is missing from group' })).toBe('api is missing from group.')
  expect(repositoriesSpoken({ ...idle, removedLine: 'Removed api', brokenLine: 'web is missing' })).toBe('Removed api.')
  expect(repositoriesSpoken({ ...idle, action: { kind: 'retrying' } })).toBe('Trying again to add the repositories.')
  expect(repositoriesSpoken({ ...idle, action: { kind: 'cancelling', name: 'api' } })).toBe('Cancelling the clone of api.')
  expect(repositoriesSpoken({ ...idle, action: { kind: 'dismissing', name: 'api' } })).toBe('Dismissing the failure for api.')
  expect(repositoriesSpoken({ ...idle, action: { kind: 'creating' } })).toBe('Creating the instruction files.')
  expect(repositoriesSpoken({ ...idle, error: 'Could not update the repositories', action: { kind: 'creating' } })).toBe('Could not update the repositories.')
})

test('add repositories speaks looking, settled, and adding count', () => {
  expect(addRepositoriesSpoken({ error: '', action: null, loading: true, settledLine: '' })).toBe('Looking for repositories.')
  expect(addRepositoriesSpoken({ error: '', action: null, loading: false, settledLine: '3 repositories found' })).toBe('3 repositories found.')
  expect(addRepositoriesSpoken({ error: '', action: { kind: 'adding', count: 1 }, loading: false, settledLine: '3 repositories found' })).toBe('Adding 1 repository.')
  expect(addRepositoriesSpoken({ error: '', action: { kind: 'adding', count: 2 }, loading: false, settledLine: '' })).toBe('Adding 2 repositories.')
  expect(addRepositoriesSpoken({ error: 'Could not save the repositories', action: null, loading: false, settledLine: '3 repositories found' })).toBe('Could not save the repositories.')
})
