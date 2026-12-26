import { describe, expect, test } from 'bun:test'
import type { UpdateRow } from '../../../../packages/koko-client/src/updateRun.ts'
import { machineUpdatesSpoken } from './machineUpdatesModel.ts'

const row = (patch: Partial<UpdateRow> = {}): UpdateRow => ({
  machineId: 'atlas',
  name: 'Atlas',
  phase: 'skipped',
  currentVersion: '0.22.1',
  startedAt: 0,
  text: 'Check for updates',
  ...patch,
})

describe('machine updates spoken results', () => {
  test('idle rows speak the summary, ready and offline machines by name', () => {
    expect(machineUpdatesSpoken([row(), row({ machineId: 'b', name: 'Boreal' })], 'Check for updates on your machines.'))
      .toBe('Check for updates on your machines.')
    expect(machineUpdatesSpoken([
      row({ text: 'Ready to update' }),
      row({ machineId: 'b', name: 'Boreal', text: 'Ready to update' }),
      row({ machineId: 'c', name: 'Cinder', text: 'Offline' }),
    ], '2 machines can update'))
      .toBe('2 machines can update. Ready to update: Atlas and Boreal. Cinder is offline.')
  })

  test('checking and active phases speak by name, progress stays out', () => {
    const downloading = row({ phase: 'downloading', text: 'Downloading', progress: 12, targetVersion: '0.23.0', startedAt: 1 })
    const later = { ...downloading, progress: 87 }
    expect(machineUpdatesSpoken([downloading], 'Updating 1 machine…')).toBe('Updating 1 machine. Downloading on Atlas.')
    expect(machineUpdatesSpoken([later], 'Updating 1 machine…')).toBe(machineUpdatesSpoken([downloading], 'Updating 1 machine…'))
    expect(machineUpdatesSpoken([
      row({ phase: 'checking', text: 'Checking…', startedAt: 1 }),
      row({ machineId: 'b', name: 'Boreal', phase: 'installing', text: 'Installing', startedAt: 1 }),
      row({ machineId: 'c', name: 'Cinder', phase: 'restarting', text: 'Restarting…', startedAt: 1 }),
      row({ machineId: 'd', name: 'Dune', phase: 'waiting', text: 'Waiting for “Review network changes”', startedAt: 1 }),
    ], 'Updating 4 machines…'))
      .toBe('Updating 4 machines. Checking Atlas for updates. Installing on Boreal. Restarting Cinder. Dune is waiting for “Review network changes”.')
  })

  test('settled rows name updated versions, failures, started and skipped reasons', () => {
    expect(machineUpdatesSpoken([
      row({ phase: 'updated', text: 'Updated', currentVersion: '0.23.0', startedAt: 1 }),
      row({ machineId: 'b', name: 'Boreal', phase: 'failed', text: 'Unable to finish the update. Retry the update.', startedAt: 1 }),
      row({ machineId: 'c', name: 'Cinder', phase: 'legacy', text: 'Update started', startedAt: 1 }),
      row({ machineId: 'd', name: 'Dune', text: 'Update from this machine', startedAt: 1 }),
      row({ machineId: 'e', name: 'Ember', text: 'Already on 0.23.0', startedAt: 1 }),
    ], '1 machine needs a retry'))
      .toBe('1 machine needs a retry. Atlas updated to 0.23.0. Boreal failed. Unable to finish the update. Retry the update. Update started on Cinder. Dune: Update from this machine.')
  })

  test('an error summary speaks first, empty rows speak it alone', () => {
    expect(machineUpdatesSpoken([], 'Check for updates on your machines.')).toBe('Check for updates on your machines.')
    expect(machineUpdatesSpoken([
      row({ phase: 'failed', text: 'Unable to start the update. Check the connection and retry.', startedAt: 1 }),
    ], 'Koko could not update your machines.'))
      .toBe('Koko could not update your machines. Atlas failed. Unable to start the update. Check the connection and retry.')
    expect(machineUpdatesSpoken([], '')).toBe('')
  })
})
