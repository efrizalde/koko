import { expect, test } from 'bun:test'
import { latestToastAnnouncement, type ToastAnnouncementItem } from './toastAnnouncement.ts'

const item = (patch: Partial<ToastAnnouncementItem>): ToastAnnouncementItem => ({
  key: 'a',
  title: 'Image copied',
  leaving: false,
  ...patch,
})

test('the newest toast speaks its title and description as one line', () => {
  expect(latestToastAnnouncement([item({}), item({ key: 'b', title: 'Unable to copy image', description: 'Use Save image instead.' })])).toEqual({
    key: 'b',
    text: 'Unable to copy image. Use Save image instead.',
  })
  expect(latestToastAnnouncement([item({ title: 'Saved.', description: 'Notes updated.' })])?.text).toBe('Saved. Notes updated.')
  expect(latestToastAnnouncement([item({})])?.text).toBe('Image copied')
})

test('leaving and progress toasts stay silent, older live toasts still speak', () => {
  expect(latestToastAnnouncement([item({ leaving: true })])).toBeNull()
  expect(latestToastAnnouncement([item({ progress: 0.5, description: 'Halfway' })])).toBeNull()
  expect(latestToastAnnouncement([item({}), item({ key: 'b', title: 'Downloading', progress: 0.5 })])?.key).toBe('a')
  expect(latestToastAnnouncement([])).toBeNull()
})
