import { expect, test } from 'bun:test'
import { settingsRecoverySpoken } from './settingsRecoverySpoken.ts'

test('unavailable startup speaks the plain line and the rejected diagnosis', () => {
  expect(settingsRecoverySpoken({ phase: 'unavailable' })).toBe('This environment is unavailable. Reconnect or choose another machine.')
  expect(settingsRecoverySpoken({ phase: 'idle', reason: 'The settings file is not valid JSON at line 4, column 3.' }))
    .toBe('Koko cannot start: settings file rejected. The settings file is not valid JSON at line 4, column 3.')
})

test('confirming, busy, failed, and done speak their visible words', () => {
  expect(settingsRecoverySpoken({ phase: 'confirming' })).toContain('Move the rejected file aside as a timestamped backup')
  expect(settingsRecoverySpoken({ phase: 'confirming' })).toContain('Provider sign-ins and this machine’s identity are stored separately')
  expect(settingsRecoverySpoken({ phase: 'busy' })).toBe('Backing up the rejected settings and writing default settings.')
  expect(settingsRecoverySpoken({ phase: 'failed', error: 'Koko is running with the data folder /data. Stop it first.' }))
    .toBe('Koko is running with the data folder /data. Stop it first.')
  expect(settingsRecoverySpoken({ phase: 'done', backup: '/data/settings.json.rejected-20261215-114200' }))
    .toBe('Moved the rejected settings to /data/settings.json.rejected-20261215-114200 and wrote default settings. Restore the backup by copying it back over settings.json.')
})
