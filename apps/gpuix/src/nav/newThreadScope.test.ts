// New Thread scope precedence (issue #146, Option A): thread project, then
// Space, then machine filter, then free chat.
import { expect, test } from 'bun:test'
import { resolveNewThreadScope, type NewThreadScopeInput } from './newThreadScope.ts'

const base: NewThreadScopeInput = {
  threadProjectId: null,
  spaceProjectIds: [],
  machineFilter: null,
  machineProjectIds: [],
  projectOnMachine: () => false,
}

test('the thread on screen wins over Space and machine filter', () => {
  const scope = resolveNewThreadScope({
    ...base,
    threadProjectId: 'thread-project',
    spaceProjectIds: ['space-project'],
    machineFilter: 'vps',
    machineProjectIds: ['machine-project'],
    projectOnMachine: () => true,
  })
  expect(scope).toEqual({ projectId: 'thread-project', via: 'thread', machineId: 'vps' })
})

test('the last-used project wins over the Space and pins the filtered machine', () => {
  const scope = resolveNewThreadScope({
    ...base,
    recentProjectId: 'recent-project',
    spaceProjectIds: ['space-project'],
    machineFilter: 'vps',
    machineProjectIds: ['machine-project'],
    projectOnMachine: (id) => id === 'recent-project',
  })
  expect(scope).toEqual({ projectId: 'recent-project', via: 'recent', machineId: 'vps' })
})

test('a free-chat thread falls through to the Space (threadProjectId null)', () => {
  const scope = resolveNewThreadScope({ ...base, spaceProjectIds: ['space-project', 'other'] })
  expect(scope).toEqual({ projectId: 'space-project', via: 'space', machineId: null })
})

test('the Space wins over the machine filter, and pins it when the project is there', () => {
  const scope = resolveNewThreadScope({
    ...base,
    spaceProjectIds: ['space-project'],
    machineFilter: 'vps',
    machineProjectIds: ['machine-project'],
    projectOnMachine: (id) => id === 'space-project',
  })
  expect(scope).toEqual({ projectId: 'space-project', via: 'space', machineId: 'vps' })
})

test('no pin when the chosen project has no checkout on the filtered machine', () => {
  const scope = resolveNewThreadScope({
    ...base,
    threadProjectId: 'thread-project',
    machineFilter: 'vps',
    machineProjectIds: ['machine-project'],
    projectOnMachine: (id) => id === 'machine-project',
  })
  expect(scope).toEqual({ projectId: 'thread-project', via: 'thread', machineId: null })
})

test('the machine filter picks its first project when thread and Space give none', () => {
  const scope = resolveNewThreadScope({
    ...base,
    machineFilter: 'vps',
    machineProjectIds: ['machine-project', 'second'],
    projectOnMachine: () => true,
  })
  expect(scope).toEqual({ projectId: 'machine-project', via: 'machine', machineId: 'vps' })
})

test('a machine filter with no projects on it falls to a free chat', () => {
  const scope = resolveNewThreadScope({ ...base, machineFilter: 'vps', machineProjectIds: [] })
  expect(scope).toEqual({ projectId: null, via: 'free', machineId: null })
})

test('no signals at all is a free chat (the old behavior)', () => {
  expect(resolveNewThreadScope(base)).toEqual({ projectId: null, via: 'free', machineId: null })
})
