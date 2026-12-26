import { expect, test } from 'bun:test'
import { antigravitySpoken } from './antigravitySpoken.ts'

const settled = { available: true, busy: null, signedIn: false, email: null } as const

test('antigravity speaks key busy and the terminal login line', () => {
  expect(antigravitySpoken({ ...settled, available: false })).toBe('')
  expect(antigravitySpoken(settled))
    .toBe('Opens Antigravity in a terminal so you can finish in your browser.')
  expect(antigravitySpoken({ ...settled, signedIn: true })).toBe('Signed in.')
  expect(antigravitySpoken({ ...settled, signedIn: true, email: 'a@example.com' }))
    .toBe('Signed in as a@example.com.')
  expect(antigravitySpoken({ ...settled, busy: 'save' })).toBe('Saving the Gemini API key.')
  expect(antigravitySpoken({ ...settled, busy: 'remove', signedIn: true }))
    .toBe('Removing the Gemini API key.')
})
