import { expect, test } from 'bun:test'
import type { MachineCard } from './types.ts'
import { updateAllConfirmation, updateRunSummary, type UpdateRow } from './updateRun.ts'

const member = (over: Partial<MachineCard> & { machine_id: string; name: string }): MachineCard =>
  ({ os: 'linux', status: 'online', ...over })
const update = (over: Partial<NonNullable<MachineCard['update']>>) => ({
  status: 'available' as const, message: '', current_version: '0.5.3', latest_version: '0.5.4', checked_at: null, ...over,
})
const row = (over: Partial<UpdateRow> & { machineId: string }): UpdateRow =>
  ({ name: over.machineId, phase: 'skipped', currentVersion: '0.5.4', startedAt: 0, text: 'Already on 0.5.4', ...over })

test('the update confirmation names the version change, busy work, and unverified offline machines', () => {
  const confirmation = updateAllConfirmation([
    member({ machine_id: 'a', name: 'Desk', version: '0.5.3', update: update({}) }),
    member({ machine_id: 'b', name: 'VPS', version: '0.5.3', update: update({ status: 'waiting', busy_thread: 'Fix the build' }) }),
    member({ machine_id: 'c', name: 'Laptop', status: 'offline', version: '0.5.4', update: update({ status: 'current', current_version: '0.5.4' }) }),
    member({ machine_id: 'd', name: 'Mini', version: '0.5.4', update: update({ status: 'current', current_version: '0.5.4' }) }),
    member({ machine_id: 'e', name: 'Shelf', status: 'paused', version: '0.5.4', update: update({ status: 'current', current_version: '0.5.4' }) }),
  ])
  expect(confirmation.title).toBe('Update all machines?')
  expect(confirmation.confirm).toBe('Update all')
  expect(confirmation.message).toContain('Desk updates from 0.5.3 to 0.5.4.')
  expect(confirmation.message).toContain('VPS is busy with “Fix the build” and waits for it to finish.')
  expect(confirmation.message).toContain('Laptop is offline, so its version is not verified.')
  expect(confirmation.message).not.toContain('Laptop is already')
  expect(confirmation.message).toContain('Mini is already on 0.5.4.')
  expect(confirmation.message).toContain('Shelf is paused, so its version is not verified.')
  expect(confirmation.message).not.toContain('Shelf is already')
  expect(confirmation.message).toContain('then restarts to finish updating.')
})

test('a machine that was not checked is never summarized as up to date', () => {
  expect(updateRunSummary({ a: row({ machineId: 'a' }), b: row({ machineId: 'b', text: 'Offline' }) }))
    .toBe('1 machine was not checked')
  expect(updateRunSummary({
    a: row({ machineId: 'a', phase: 'updated', text: 'Updated' }),
    b: row({ machineId: 'b', text: 'Offline' }),
    c: row({ machineId: 'c', text: 'Update from this machine' }),
  })).toBe('Updates finished, 2 machines were not checked')
  expect(updateRunSummary({ a: row({ machineId: 'a' }), b: row({ machineId: 'b' }) }))
    .toBe('All machines on 0.5.4')
})
