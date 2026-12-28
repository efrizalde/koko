import { describe, expect, test } from 'bun:test'
import { pairedDevicesSpoken } from './pairedDevicesSpoken.ts'

const none = { offline: false, loaded: true, failed: false, active: 0, revoked: 0 }

describe('pairedDevicesSpoken', () => {
  test('loading and failed empty stay silent beside their spoken sources, empty and offline speak the visible copy', () => {
    expect(pairedDevicesSpoken({ ...none, loaded: false })).toBe('')
    expect(pairedDevicesSpoken({ ...none, failed: true })).toBe('')
    expect(pairedDevicesSpoken(none)).toBe('No devices yet. Devices you pair show up here.')
    expect(pairedDevicesSpoken({ ...none, offline: true, loaded: false }))
      .toBe('Not connected. Connect to this machine to see and manage the devices paired with it.')
  })

  test('settled line names paired and revoked counts, singular and plural', () => {
    expect(pairedDevicesSpoken({ ...none, active: 2, revoked: 1 })).toBe('Your devices ready. 2 paired devices, 1 revoked.')
    expect(pairedDevicesSpoken({ ...none, active: 1 })).toBe('Your devices ready. 1 paired device.')
    expect(pairedDevicesSpoken({ ...none, revoked: 3 })).toBe('No active devices, 3 revoked.')
  })

  test('failure beside standing rows keeps the count', () => {
    expect(pairedDevicesSpoken({ ...none, failed: true, active: 2 })).toBe('Your devices ready. 2 paired devices.')
  })
})
