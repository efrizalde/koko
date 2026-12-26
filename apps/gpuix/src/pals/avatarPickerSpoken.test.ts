import { expect, test } from 'bun:test'
import { avatarPickerCurrentResult, avatarPickerSpoken } from './avatarPickerSpoken.ts'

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
