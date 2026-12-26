import { expect, test } from 'bun:test'
import { iconPacksSpoken } from './iconPacksSpoken.ts'

test('icon pack downloads speak by name, settled stays silent', () => {
  expect(iconPacksSpoken([])).toBe('')
  expect(iconPacksSpoken([{ name: 'Kawaii', updating: false }]))
    .toBe('Downloading Kawaii icons.')
  expect(iconPacksSpoken([{ name: 'Kawaii', updating: true }]))
    .toBe('Updating Kawaii icons.')
  expect(iconPacksSpoken([
    { name: 'Kawaii', updating: false },
    { name: 'Kubai', updating: true },
  ])).toBe('Downloading Kawaii icons. Updating Kubai icons.')
})
