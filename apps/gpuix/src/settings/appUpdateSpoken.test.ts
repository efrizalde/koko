import { expect, test } from 'bun:test'
import { appUpdateSpoken } from './appUpdateSpoken.ts'

test('app update speaks busy phases and the settled line, failure stays with its toast', () => {
  const base = { waiting: false, downloading: false, status: null }
  expect(appUpdateSpoken({ ...base, phase: 'idle' })).toBe('')
  expect(appUpdateSpoken({ ...base, phase: 'checking' })).toBe('Checking for updates.')
  expect(appUpdateSpoken({ ...base, phase: 'available', downloading: true, status: '1.2.3 is ready.' }))
    .toBe('Downloading the update.')
  expect(appUpdateSpoken({ ...base, phase: 'installing', downloading: true })).toBe('Installing the update.')
  expect(appUpdateSpoken({ ...base, phase: 'installing', waiting: true }))
    .toBe('Waiting for work to finish before installing the update.')
  expect(appUpdateSpoken({ ...base, phase: 'available', status: '1.2.3 is downloaded and verified.' }))
    .toBe('1.2.3 is downloaded and verified.')
  expect(appUpdateSpoken({ ...base, phase: 'current', status: 'Up to date · checked 9:41 PM' }))
    .toBe('Up to date · checked 9:41 PM')
  expect(appUpdateSpoken({ ...base, phase: 'error', status: 'Unable to check for updates' })).toBe('')
})
