import { expect, test } from 'bun:test'
import { notificationsSpoken } from './notificationsSpoken.ts'

const granted = 'System alerts appear when Koko is in the background.'
const denied = 'Allow Koko notifications in system settings, then try again.'

test('notification access speaks checking, busy, then the visible description', () => {
  expect(notificationsSpoken({ known: false, busy: false, permission: 'not-determined', description: 'Enable access to receive alerts outside Koko.' })).toBe('Checking notification access.')
  expect(notificationsSpoken({ known: true, busy: true, permission: 'not-determined', description: 'Enable access to receive alerts outside Koko.' })).toBe('Checking notification access.')
  expect(notificationsSpoken({ known: true, busy: true, permission: 'granted', description: granted })).toBe('Sending a test notification.')
  expect(notificationsSpoken({ known: true, busy: false, permission: 'granted', description: granted })).toBe(granted)
  expect(notificationsSpoken({ known: true, busy: false, permission: 'denied', description: denied })).toBe(denied)
})
