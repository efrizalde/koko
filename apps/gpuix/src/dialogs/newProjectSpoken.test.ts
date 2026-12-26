import { expect, test } from 'bun:test'
import { newProjectSpoken } from './newProjectSpoken.ts'

test('new project dialog speaks creating by folder name, and stays quiet idle', () => {
  expect(newProjectSpoken({ creating: null })).toBe('')
  expect(newProjectSpoken({ creating: 'koko' })).toBe('Creating the koko project.')
})
