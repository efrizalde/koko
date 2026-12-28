import { expect, test } from 'bun:test'
import { advanceAvatarPickerIdentity, avatarPickerCurrentResult, avatarPickerIdentityKey, avatarPickerSpoken } from './avatarPickerSpoken.ts'

test('avatar picker speaks reading, ready, and failure once', () => {
  expect(avatarPickerSpoken({ busy: false, error: '', pickedName: null })).toBe('')
  expect(avatarPickerSpoken({ busy: true, error: '', pickedName: 'old.png' })).toBe('Reading avatar image.')
  expect(avatarPickerSpoken({ busy: false, error: '', pickedName: 'momo.png' })).toBe('Avatar image ready: momo.png.')
  expect(avatarPickerSpoken({ busy: false, error: 'Choose an image under 5 MB', pickedName: 'momo.png' })).toBe('Choose an image under 5 MB')
})

test('avatar picker drops results after an external avatar change', () => {
  const failed = { error: { message: 'Choose an image under 5 MB', identity: 'pal-a' }, picked: null }
  expect(avatarPickerCurrentResult(failed, 'pal-a', null).error).toBe('Choose an image under 5 MB')
  expect(avatarPickerCurrentResult(failed, 'pal-b', null).error).toBe('')

  const picked = { error: null, picked: { name: 'momo.png', preview: 'preview-a' } }
  expect(avatarPickerCurrentResult(picked, 'pal-a', 'preview-a').pickedName).toBe('momo.png')
  expect(avatarPickerCurrentResult(picked, 'pal-a', 'preview-b').pickedName).toBeNull()
  expect(avatarPickerCurrentResult(picked, 'pal-a', null).pickedName).toBeNull()
})

test('avatar picker identity epoch stays stale after A to B to A', () => {
  let shown = { value: 'pal-a', epoch: 0 }
  const startedFor = avatarPickerIdentityKey(shown)
  const failed = { error: { message: 'Choose an image under 5 MB', identity: startedFor }, picked: null }

  shown = advanceAvatarPickerIdentity(shown, 'pal-a')
  expect(avatarPickerIdentityKey(shown)).toBe(startedFor)
  expect(avatarPickerCurrentResult(failed, avatarPickerIdentityKey(shown), null).error).toBe('Choose an image under 5 MB')

  shown = advanceAvatarPickerIdentity(shown, 'pal-b')
  expect(avatarPickerIdentityKey(shown)).not.toBe(startedFor)
  shown = advanceAvatarPickerIdentity(shown, 'pal-a')
  expect(shown).toEqual({ value: 'pal-a', epoch: 2 })
  expect(avatarPickerIdentityKey(shown)).not.toBe(startedFor)
  expect(avatarPickerCurrentResult(failed, avatarPickerIdentityKey(shown), null).error).toBe('')
})
