import { expect, test } from 'bun:test'
import { activeDriver, computerOs, driverHint, driverSetting, noteKey, offeredDrivers, thisComputer } from './computerModel.ts'

test('platform words follow status, then the local OS', () => {
  expect(thisComputer(computerOs({ platform: 'macos' }))).toBe('this Mac')
  expect(thisComputer(computerOs({ platform: 'windows' }, 'darwin'))).toBe('this PC')
  expect(thisComputer(computerOs({ platform: 'linux' }, 'darwin'))).toBe('this computer')
  expect(thisComputer(computerOs(null, 'win32'))).toBe('this PC')
  expect(thisComputer(computerOs({ platform: null }, 'linux'))).toBe('this computer')
})
test('older daemons without drivers fall back to the platform', () => {
  expect(offeredDrivers({}, 'macos')).toEqual(['cua_driver'])
  expect(offeredDrivers({}, 'windows')).toEqual(['agent_desktop'])
  expect(offeredDrivers({ drivers: ['cua_driver', 'agent_desktop'] }, 'macos')).toEqual(['cua_driver', 'agent_desktop'])
  expect(activeDriver({}, 'linux')).toBe('agent_desktop')
  expect(activeDriver({ driver: 'agent_desktop', drivers: ['cua_driver', 'agent_desktop'] }, 'macos')).toBe('agent_desktop')
  expect(activeDriver({ drivers: ['cua_driver', 'agent_desktop'] }, 'macos', 'agent_desktop')).toBe('agent_desktop')
  expect(activeDriver({}, 'macos', 'agent_desktop')).toBe('cua_driver')
})
test('the default driver clears the setting', () => {
  const offered = ['cua_driver', 'agent_desktop'] as const
  expect(driverSetting('cua_driver', [...offered])).toBeNull()
  expect(driverSetting('agent_desktop', [...offered])).toBe('agent_desktop')
  expect(driverHint('macos', true)).toContain('this Mac only')
})
test('notes key by app id', () => {
  expect(noteKey({ bundle_id: 'a', app_id: 'code.exe' })).toBe('code.exe')
  expect(noteKey({ bundle_id: 'a' })).toBe('a')
  // An older daemon's default app id is an empty string.
  expect(noteKey({ bundle_id: 'a', app_id: '' })).toBe('a')
})
import { checkTitle, readyHint, safetyNote } from './computerModel.ts'
test('check titles', () => {
  expect(checkTitle('uia')).toBe('UI Automation')
  expect(checkTitle('some_new_check')).toBe('Some new check')
  expect(checkTitle('atspi')).toBe('Accessibility bus (AT-SPI)')
})
test('Codex gets the tools on Linux only', () => {
  expect(readyHint('linux')).not.toContain('Codex')
  expect(readyHint('windows')).toContain('except Codex')
  expect(readyHint('macos')).toContain('except Codex')
})
test('the safety note names each OS', () => {
  expect(safetyNote('macos')).toContain('Keychain Access')
  expect(safetyNote('windows')).toContain('Credential Manager')
  expect(safetyNote('linux')).not.toContain('Codex')
})
import { COMPUTER_UNSUPPORTED, COMPUTER_UNSUPPORTED_TITLE, computerSpoken } from './computerModel.ts'
test('computer use speaks checking, busy, then the setup summary', () => {
  const base = { failed: false, supported: true, busy: null, driverName: 'CuaDriver', update: false, enabled: true, ready: false, installed: false, needsInstall: true } as const
  expect(computerSpoken({ ...base, supported: null })).toBe('Checking computer use.')
  expect(computerSpoken({ ...base, supported: null, failed: true })).toBe('')
  expect(computerSpoken({ ...base, supported: false })).toBe(`${COMPUTER_UNSUPPORTED_TITLE}. ${COMPUTER_UNSUPPORTED}`)
  expect(computerSpoken({ ...base, busy: 'install' })).toBe('Installing CuaDriver.')
  expect(computerSpoken({ ...base, busy: 'install', update: true, installed: true })).toBe('Updating CuaDriver.')
  expect(computerSpoken({ ...base, busy: 'grant', installed: true, needsInstall: false })).toBe('Opening permission setup.')
  expect(computerSpoken({ ...base, installMessage: 'CuaDriver is not installed' })).toBe('Finish setup below to start. CuaDriver is not installed.')
  expect(computerSpoken({ ...base, ready: true, installed: true, needsInstall: false, readiness: 'Ready. Ask any agent to use an app.' })).toBe('Ready. Ask any agent to use an app.')
  expect(computerSpoken({ ...base, enabled: false })).toBe('Computer use is off. CuaDriver is not installed.')
  expect(computerSpoken({ ...base, enabled: false, installed: true, needsInstall: false })).toBe('Computer use is off. CuaDriver is installed.')
})
