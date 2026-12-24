// Where a schedule lives, as the window sees it: one list from every machine, an away machine's rows marked, and a schedule
// for a machine that keeps its own saved there.
import { describe, expect, test } from 'bun:test'
import type { Schedule } from '../../../../packages/koko-client/src/types.ts'
import { listLine } from './format.ts'
import { belongsToThread, draftZone, homeFor, listedProject, mergeLists, moveOffer, projectOn, viewMachine, type Machines } from './homes.ts'

const schedule = (id: string, patch: Partial<Schedule> = {}) =>
  ({ id, name: id, prompt: 'x', project_id: 'p', provider: { kind: 'claude-code', instance: 'default' }, machine: { kind: 'home' }, timing: { kind: 'daily', time: '08:00' }, time_zone: 'UTC', thread_policy: 'new_each', missed: 'skip', enabled: true, created_at: '', updated_at: '', ...patch }) as Schedule

const machines: Machines = { localId: 'mac', keeps: (id) => id === 'fedora' }
const names = (id: string) => ({ mac: 'Mac', fedora: 'fedora', old: 'old box' })[id]

describe('the list', () => {
  test('a kept thread belongs to the schedule holder unless it names another machine', () => {
    const kept = { ...schedule('a', { thread_id: 'chat', thread_policy: 'continue' }), holder: 'fedora' }
    expect(belongsToThread(kept, 'chat', undefined, 'mac')).toBe(false)
    expect(belongsToThread(kept, 'chat', 'fedora', 'mac')).toBe(true)
    const elsewhere = { ...kept, thread_machine_id: 'mac' }
    expect(belongsToThread(elsewhere, 'chat', undefined, 'mac')).toBe(true)
    expect(belongsToThread(elsewhere, 'chat', 'fedora', 'mac')).toBe(false)
    expect(belongsToThread(elsewhere, 'other', undefined, 'mac')).toBe(false)
  })

  test('shows every machine’s schedules together and marks the ones on a machine that is away', () => {
    const merged = mergeLists({
      '': { schedules: [schedule('here')], offline: false },
      fedora: { schedules: [schedule('review')], offline: true },
    })
    expect(Object.keys(merged).sort()).toEqual(['fedora/review', 'here'])
    expect(merged.here).toMatchObject({ holder: '' })
    expect(merged.here!.unavailable).toBeUndefined()
    expect(merged['fedora/review']).toMatchObject({ holder: 'fedora', unavailable: true })
    expect(listLine(merged['fedora/review']!, { away: 'fedora' })).toEqual({ text: 'fedora is offline', tone: 'muted' })
  })
  test('the same id on two machines (a move that got no answer) is two rows', () => {
    expect(Object.keys(mergeLists({ '': { schedules: [schedule('s')], offline: false }, fedora: { schedules: [schedule('s')], offline: false } }))).toHaveLength(2)
  })
})

describe('where a schedule lives', () => {
  test('a machine that keeps its own schedules keeps the ones that run on it', () => {
    expect(homeFor({ kind: 'fixed', machine_id: 'fedora', name: 'fedora' }, undefined, machines)).toBe('fedora')
    expect(homeFor({ kind: 'fixed', machine_id: 'fedora', name: 'fedora' }, '', machines)).toBe('fedora')
  })
  test('this computer, any computer and an older machine keep it where it is', () => {
    expect(homeFor({ kind: 'home' }, 'fedora', machines)).toBe('')
    expect(homeFor({ kind: 'any' }, 'fedora', machines)).toBe('fedora')
    expect(homeFor({ kind: 'any' }, undefined, machines)).toBe('')
    expect(homeFor({ kind: 'fixed', machine_id: 'old', name: 'old box' }, undefined, machines)).toBe('')
  })
  test('"this computer" is this window’s computer', () => {
    expect(viewMachine({ kind: 'home' }, 'fedora', machines, names)).toEqual({ kind: 'fixed', machine_id: 'fedora', name: 'fedora' })
    expect(viewMachine({ kind: 'fixed', machine_id: 'mac', name: 'Mac' }, 'fedora', machines, names)).toEqual({ kind: 'home' })
    expect(viewMachine({ kind: 'home' }, '', machines, names)).toEqual({ kind: 'home' })
  })
  test('a schedule made before, kept here but running on fedora, offers a move there', () => {
    const fixed = { ...schedule('s', { machine: { kind: 'fixed', machine_id: 'fedora', name: 'fedora' } }), holder: '' }
    expect(moveOffer(fixed, machines, () => true)).toBe('fedora')
    expect(moveOffer(fixed, machines, () => false)).toBeNull()
    expect(moveOffer({ ...fixed, holder: 'fedora' }, machines, () => true)).toBeNull()
    expect(moveOffer({ ...fixed, machine: { kind: 'fixed', machine_id: 'old', name: 'old box' } }, machines, () => true)).toBeNull()
  })
  test('a new schedule takes the zone of the computer that will keep it', () => {
    const zones = { '': 'Asia/Jakarta', fedora: 'Europe/Berlin' }
    const keeper = homeFor({ kind: 'fixed', machine_id: 'fedora', name: 'fedora' }, undefined, machines)
    expect(draftZone({ editing: false, keeper, current: 'Asia/Jakarta', zones })).toBe('Europe/Berlin')
    // Switching Runs on back to this computer restores this computer's zone.
    expect(draftZone({ editing: false, keeper: homeFor({ kind: 'home' }, undefined, machines), current: 'Europe/Berlin', zones })).toBe('Asia/Jakarta')
    // A machine that does not keep its own schedules is kept here, so this computer's zone applies.
    expect(draftZone({ editing: false, keeper: homeFor({ kind: 'fixed', machine_id: 'old', name: 'old box' }, undefined, machines), current: 'Europe/Berlin', zones })).toBe('Asia/Jakarta')
  })
  test('an existing schedule keeps its saved zone when Runs on changes', () => {
    const zones = { '': 'Asia/Jakarta', fedora: 'Europe/Berlin' }
    expect(draftZone({ editing: true, keeper: 'fedora', current: 'America/New_York', zones })).toBe('America/New_York')
    expect(draftZone({ editing: true, keeper: '', current: 'America/New_York', zones })).toBe('America/New_York')
  })
  test('a keeper that has not answered leaves the zone unchanged', () => {
    expect(draftZone({ editing: false, keeper: 'fedora', current: 'Asia/Jakarta', zones: { '': 'Asia/Jakarta' } })).toBe('Asia/Jakarta')
    expect(draftZone({ editing: false, keeper: 'fedora', current: 'Europe/Berlin', zones: {} })).toBe('Europe/Berlin')
  })
  test('a schedule names the project with its own machine’s id', () => {
    const projects = [{ listed: 'p-mac', copies: [{ machineId: 'mac', projectId: 'p-mac' }, { machineId: 'fedora', projectId: 'p-fedora' }] }]
    expect(listedProject('p-fedora', 'fedora', projects)).toBe('p-mac')
    expect(projectOn('p-mac', 'fedora', machines, projects)).toBe('p-fedora')
    expect(projectOn('p-mac', '', machines, projects)).toBe('p-mac')
    expect(projectOn('p-other', 'fedora', machines, projects)).toBeNull()
  })
})
