import { expect, test } from 'bun:test'
import { integrationsActionSpoken, integrationsBusyLabel } from './integrationsActionSpoken.ts'

test('integration actions speak by name while they run, then the notice', () => {
  expect(integrationsBusyLabel('install', 'Calendar')).toBe('Installing Calendar.')
  expect(integrationsBusyLabel('uninstall', 'Calendar')).toBe('Uninstalling Calendar.')
  expect(integrationsBusyLabel('enable', 'Calendar')).toBe('Enabling Calendar.')
  expect(integrationsBusyLabel('disable', 'Calendar')).toBe('Disabling Calendar.')
  expect(integrationsBusyLabel('update', 'Calendar')).toBe('Updating Calendar.')
  expect(integrationsActionSpoken({ busyLabel: 'Installing Calendar.', notice: 'Old notice' })).toBe('Installing Calendar.')
  expect(integrationsActionSpoken({ busyLabel: '', notice: 'Calendar installed' })).toBe('Calendar installed.')
  expect(integrationsActionSpoken({ busyLabel: '', notice: 'Calendar installed. Open the connector setup links to finish signing in.' })).toBe('Calendar installed. Open the connector setup links to finish signing in.')
  expect(integrationsActionSpoken({ busyLabel: '', notice: '  ' })).toBe('')
})
