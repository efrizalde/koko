import { expect, test } from 'bun:test'
import { cursorAccountSpoken } from './cursorAccountSpoken.ts'

const settled = { installed: true, signingIn: false, email: null, account: null, error: '' }

test('cursor account speaks sign-in, settled, and failure, silent before install', () => {
  expect(cursorAccountSpoken({ ...settled, installed: false })).toBe('')
  expect(cursorAccountSpoken(settled)).toBe('Sign in with your Cursor account to run Cursor here.')
  expect(cursorAccountSpoken({ ...settled, signingIn: true }))
    .toBe('Signing in to Cursor. Finish signing in in your browser.')
  expect(cursorAccountSpoken({ ...settled, email: 'a@example.com' })).toBe('Signed in as a@example.com.')
  expect(cursorAccountSpoken({ ...settled, account: 'api_key' })).toBe('Signed in with CURSOR_API_KEY.')
  expect(cursorAccountSpoken({ ...settled, signingIn: true, error: 'Sign-in timed out' })).toBe('Sign-in timed out.')
  expect(cursorAccountSpoken({ ...settled, installed: false, error: 'npm ci failed.' })).toBe('npm ci failed.')
})
