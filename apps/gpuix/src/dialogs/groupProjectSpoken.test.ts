import { expect, test } from 'bun:test'
import { groupProjectSpoken } from './groupProjectSpoken.ts'

const idle = { busyName: '', error: '', addError: '', scanning: '', settled: '' } as const

test('group sheet speaks scanning, settled, errors, and adding, and stays quiet idle', () => {
  expect(groupProjectSpoken(idle)).toBe('')
  expect(groupProjectSpoken({ ...idle, scanning: 'Looking for git repositories in work…' })).toBe('Looking for git repositories in work.')
  expect(groupProjectSpoken({ ...idle, settled: '2 repositories. Each keeps its own branches.' })).toBe('2 repositories. Each keeps its own branches.')
  expect(groupProjectSpoken({ ...idle, addError: 'That folder is outside work', settled: 'Pick at least one repository.' })).toBe('That folder is outside work.')
  expect(groupProjectSpoken({ ...idle, error: 'Could not create the group.', addError: 'That folder is outside work.' })).toBe('Could not create the group.')
  expect(groupProjectSpoken({ ...idle, busyName: 'work', error: 'old' })).toBe('Adding work.')
})
