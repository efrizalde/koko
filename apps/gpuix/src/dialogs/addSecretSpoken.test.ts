import { expect, test } from 'bun:test'
import { addSecretSpoken } from './addSecretSpoken.ts'

const idle = { error: '', busy: false, savingName: '', invalidName: false, message: null }

test('add secret speaks the target check, saving, and failures, and stays quiet idle', () => {
  expect(addSecretSpoken(idle)).toBe('')
  expect(addSecretSpoken({ ...idle, message: 'Saves to .env, which Git ignores.' })).toBe('Saves to .env, which Git ignores.')
  expect(addSecretSpoken({ ...idle, message: 'Git tracks .env, so it can\'t hold a key. Choose another file' })).toBe('Git tracks .env, so it can\'t hold a key. Choose another file.')
  expect(addSecretSpoken({ ...idle, invalidName: true, message: 'Saves to .env, which Git ignores.' })).toBe('Use capital letters, digits and underscores, and do not start with a digit.')
  expect(addSecretSpoken({ ...idle, busy: true, savingName: 'STRIPE_SECRET_KEY', message: '.env already has OTHER. Saving replaces it.' })).toBe('Saving STRIPE_SECRET_KEY.')
  expect(addSecretSpoken({ ...idle, error: 'Could not save the secret', busy: true, savingName: 'STRIPE_SECRET_KEY' })).toBe('Could not save the secret.')
})
