import { expect, test } from 'bun:test'
import { machineSetupSpoken } from './machineSetupSpoken.ts'

const EMPTY = 'No other saved connections found. Add a machine by SSH or pairing invitation below.'

test('machine setup stays silent beside the Working row and a failed check, then counts by state', () => {
  expect(machineSetupSpoken(true, [], false, EMPTY)).toBe('')
  expect(machineSetupSpoken(true, ['ready'], false, EMPTY)).toBe('Checking saved connections.')
  expect(machineSetupSpoken(false, [], true, EMPTY)).toBe('')
  expect(machineSetupSpoken(false, [], false, EMPTY)).toBe(EMPTY)
  expect(machineSetupSpoken(false, ['ready'], false, EMPTY)).toBe('1 saved connection. 1 connected.')
  expect(machineSetupSpoken(false, ['ready', 'checking', 'error', 'access'], false, EMPTY)).toBe('4 saved connections. 1 connected, 1 waiting, 1 access needed, 1 needs attention.')
  expect(machineSetupSpoken(false, ['install', 'off', 'canceled', 'queued'], true, EMPTY)).toBe('4 saved connections. 1 waiting, 1 not installed, 1 switched off, 1 canceled.')
})
