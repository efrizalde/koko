import { expect, test } from 'bun:test'
import { foldersSpoken } from './foldersSpoken.ts'

test('folders dialog speaks the running action, then the save blocker, and stays quiet idle', () => {
  expect(foldersSpoken({ action: null, blocker: null })).toBe('')
  expect(foldersSpoken({ action: 'Checking the picked folders.', blocker: null })).toBe('Checking the picked folders.')
  expect(foldersSpoken({ action: 'Saving the folders.', blocker: 'Remove the folder that can’t be added.' })).toBe('Saving the folders.')
  expect(foldersSpoken({ action: null, blocker: 'Give each folder a different name.' })).toBe('Give each folder a different name.')
  expect(foldersSpoken({ action: null, blocker: 'Give each folder a different name' })).toBe('Give each folder a different name.')
  expect(foldersSpoken({ action: null, blocker: '  ' })).toBe('')
})
