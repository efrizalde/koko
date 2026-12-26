import { expect, test } from 'bun:test'
import { secretCatchCheckKey, secretCatchSpoken } from './secretCatchSpoken.ts'

const idle = { error: '', busy: false, storingName: '', storingFile: '', invalidName: false, message: null }

test('secret catch speaks the target check, storing, and failures, and stays quiet idle', () => {
  expect(secretCatchSpoken(idle)).toBe('')
  expect(secretCatchSpoken({ ...idle, message: 'Saved to .env.local, which Git ignores.' })).toBe('Saved to .env.local, which Git ignores.')
  expect(secretCatchSpoken({ ...idle, message: "Git tracks .env, so it can't hold a key. Choose another file" })).toBe("Git tracks .env, so it can't hold a key. Choose another file.")
  expect(secretCatchSpoken({ ...idle, invalidName: true, message: 'Saved to .env, which Git ignores.' })).toBe('Use letters, digits and underscores, and start with a letter.')
  expect(secretCatchSpoken({ ...idle, busy: true, storingName: 'STRIPE_SECRET_KEY', storingFile: '.env.local', message: '.env already has OTHER. Storing replaces it.' })).toBe('Storing STRIPE_SECRET_KEY in .env.local.')
  expect(secretCatchSpoken({ ...idle, error: 'Could not store the key', busy: true, storingName: 'STRIPE_SECRET_KEY', storingFile: '.env.local' })).toBe('Could not store the key.')
})

test('a target check key changes with the workspace', () => {
  const key = secretCatchCheckKey({ thread_id: 'thread-a' }, 'STRIPE_SECRET_KEY', '.env.local')
  expect(secretCatchCheckKey({ thread_id: 'thread-a' }, 'STRIPE_SECRET_KEY', '.env.local')).toBe(key)
  expect(secretCatchCheckKey({ thread_id: 'thread-b' }, 'STRIPE_SECRET_KEY', '.env.local')).not.toBe(key)
  expect(secretCatchCheckKey({ project_id: 'thread-a' }, 'STRIPE_SECRET_KEY', '.env.local')).not.toBe(key)
  expect(secretCatchCheckKey({ thread_id: 'thread-a', machine_id: 'machine-a' }, 'STRIPE_SECRET_KEY', '.env.local')).not.toBe(key)
  expect(secretCatchCheckKey({ thread_id: 'thread-a', machine_id: 'machine-b' }, 'STRIPE_SECRET_KEY', '.env.local'))
    .not.toBe(secretCatchCheckKey({ thread_id: 'thread-a', machine_id: 'machine-a' }, 'STRIPE_SECRET_KEY', '.env.local'))
  expect(secretCatchCheckKey({ project_id: 'project-a', machine_id: 'machine-b' }, 'STRIPE_SECRET_KEY', '.env.local'))
    .not.toBe(secretCatchCheckKey({ project_id: 'project-a', machine_id: 'machine-a' }, 'STRIPE_SECRET_KEY', '.env.local'))
})
