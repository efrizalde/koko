import { expect, test } from 'bun:test'
import { latestToastAnnouncement, type ToastAnnouncementItem } from './toastAnnouncement.ts'

const item = (patch: Partial<ToastAnnouncementItem>): ToastAnnouncementItem => ({
  key: 'a',
  shows: 1,
  title: 'Image copied',
  leaving: false,
  ...patch,
})

test('the newest toast speaks its title and description as one line', () => {
  expect(latestToastAnnouncement([item({}), item({ key: 'b', title: 'Unable to copy image', description: 'Use Save image instead.' })])).toEqual({
    key: 'b#1',
    text: 'Unable to copy image. Use Save image instead.',
  })
  expect(latestToastAnnouncement([item({ title: 'Saved.', description: 'Notes updated.' })])?.text).toBe('Saved. Notes updated.')
  expect(latestToastAnnouncement([item({})])?.text).toBe('Image copied')
})

test('leaving and progress toasts stay silent, older live toasts still speak', () => {
  expect(latestToastAnnouncement([item({ leaving: true })])).toBeNull()
  expect(latestToastAnnouncement([item({ progress: 0.5, description: 'Halfway' })])).toBeNull()
  expect(latestToastAnnouncement([item({}), item({ key: 'b', title: 'Downloading', progress: 0.5 })])?.key).toBe('a#1')
  expect(latestToastAnnouncement([])).toBeNull()
})

test('an identical stable id re-show gets a fresh announcement key', () => {
  const first = latestToastAnnouncement([item({})])
  const second = latestToastAnnouncement([item({ shows: 2 })])
  expect(second?.text).toBe(first?.text)
  expect(second?.key).not.toBe(first?.key)
})
