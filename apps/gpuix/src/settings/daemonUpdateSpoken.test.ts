import { describe, expect, test } from 'bun:test'
import { daemonUpdateSpoken } from './daemonUpdateSpoken.ts'

const base = { local: false, busy: false, error: '', loading: false, status: null }

describe('daemon update spoken results', () => {
  test('local and not checked stay silent, reading speaks', () => {
    expect(daemonUpdateSpoken({ ...base, local: true, loading: true })).toBe('')
    expect(daemonUpdateSpoken({ ...base, loading: true })).toBe('Reading daemon update status.')
    expect(daemonUpdateSpoken({ ...base, status: { status: 'not_checked', message: 'Not checked yet', latest_version: null } })).toBe('')
  })

  test('busy names checking or updating, error speaks first', () => {
    expect(daemonUpdateSpoken({ ...base, busy: true })).toBe('Checking the daemon for updates.')
    expect(daemonUpdateSpoken({ ...base, busy: true, status: { status: 'available', message: '0.23.0 is available', latest_version: '0.23.0' } }))
      .toBe('Updating the daemon to 0.23.0.')
    expect(daemonUpdateSpoken({ ...base, busy: true, error: 'Could not update the daemon' })).toBe('Could not update the daemon.')
    expect(daemonUpdateSpoken({ ...base, loading: true, status: { status: 'available', message: '0.23.0 is available', latest_version: '0.23.0' } })).toBe('')
  })

  test('settled and phase lines speak, progress wording stays stable', () => {
    expect(daemonUpdateSpoken({ ...base, status: { status: 'current', message: 'Up to date', latest_version: '0.23.0' } })).toBe('The daemon is up to date.')
    expect(daemonUpdateSpoken({ ...base, status: { status: 'available', message: '0.23.0 is available', latest_version: '0.23.0' } })).toBe('Daemon update 0.23.0 is available.')
    expect(daemonUpdateSpoken({ ...base, status: { status: 'updating', message: 'Downloading 0.23.0…', latest_version: '0.23.0' } })).toBe('Downloading 0.23.0.')
    expect(daemonUpdateSpoken({ ...base, status: { status: 'failed', message: 'The update signature does not match the download', latest_version: null } }))
      .toBe('The update signature does not match the download.')
  })
})
