// Pinned owners: an item opened from a thread on another machine keeps routing there even after a
// local-only list reload forgets the merged list's owners.
import { afterAll, expect, mock, test } from 'bun:test'

const handles = new Map<string, object>()
const hub = {
  localMachineId: 'machine-a',
  connections: () => [
    { record: { machineId: 'machine-a', name: 'Desk' } },
    { record: { machineId: 'machine-b', name: 'Studio' } },
  ],
  set: {
    handleFor: (id: string) => {
      if (!handles.has(id)) handles.set(id, { machine: id })
      return handles.get(id)
    },
  },
}
const realIndex = { ...await import('./index.ts') }
mock.module('./index.ts', () => ({ ...realIndex, machineHub: () => hub }))
const { foreignOwner, ownerClient, pinForeignOwner, pinnedIds, recordFederation, resetFederated } = await import('./federated.ts')
afterAll(() => { mock.module('./index.ts', () => realIndex) })

test('a pin names the owning machine and survives a local-only list reload', () => {
  resetFederated()
  pinForeignOwner('notes', 'note-1', 'machine-b')
  expect(foreignOwner('notes', 'note-1')).toEqual({ id: 'machine-b', name: 'Studio' })
  // A reload without the merged list clears section owners; the pin stays.
  recordFederation('notes', null)
  expect(foreignOwner('notes', 'note-1')).toEqual({ id: 'machine-b', name: 'Studio' })
  expect([...pinnedIds('notes')]).toEqual(['note-1'])
})

test('writes for a pinned item go to its owner, not the fallback', () => {
  resetFederated()
  pinForeignOwner('tasks', 'task-1', 'machine-b')
  const fallback = { machine: 'fallback' }
  expect(ownerClient('tasks', 'task-1', () => fallback as never)).toBe(handles.get('machine-b') as never)
  expect(ownerClient('tasks', 'task-2', () => fallback as never)).toBe(fallback as never)
})

test('pinning the local machine (or none) records nothing', () => {
  resetFederated()
  pinForeignOwner('notes', 'note-1', undefined)
  expect(foreignOwner('notes', 'note-1')).toBeUndefined()
  expect(pinnedIds('notes').size).toBe(0)
})

test('a merged list still records section owners beside pins', () => {
  resetFederated()
  pinForeignOwner('notes', 'note-1', 'machine-b')
  recordFederation('notes', {
    sections: [
      { machine_id: 'machine-a', machine_name: 'Desk', is_self: true, ids: ['note-2'] },
      { machine_id: 'machine-b', machine_name: 'Studio', is_self: false, ids: ['note-3'] },
    ],
  } as never)
  expect(foreignOwner('notes', 'note-1')?.id).toBe('machine-b')
  expect(foreignOwner('notes', 'note-3')?.id).toBe('machine-b')
  expect(foreignOwner('notes', 'note-2')).toBeUndefined()
})
