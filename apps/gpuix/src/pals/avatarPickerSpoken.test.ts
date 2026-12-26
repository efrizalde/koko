import { expect, test } from 'bun:test'
import { avatarPickerSpoken } from './avatarPickerSpoken.ts'

test('avatar picker speaks reading, ready, and failure once', () => {
  expect(avatarPickerSpoken({ busy: false, error: '', pickedName: null })).toBe('')
  expect(avatarPickerSpoken({ busy: true, error: '', pickedName: 'old.png' })).toBe('Reading avatar image.')
  expect(avatarPickerSpoken({ busy: false, error: '', pickedName: 'momo.png' })).toBe('Avatar image ready: momo.png.')
  expect(avatarPickerSpoken({ busy: false, error: 'Choose an image under 5 MB', pickedName: 'momo.png' })).toBe('Choose an image under 5 MB')
})
